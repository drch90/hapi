import { afterEach, describe, expect, it, vi } from 'vitest';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { AgentPtyManager } from '@/agent/AgentPtyManager';
import type { AgentState } from '@/api/types';
import type { PermissionHandlerClient } from '@/modules/common/permission/BasePermissionHandler';
import { NativeAgyProcess } from './nativeProcess';
import { AgyPtyPermissionHandler } from './permissionHandler';
import { AgyTerminalScreen, readAgyTerminalState } from './terminalState';
import type { AgyNativeQuestion, AgyNativeQuestionDecision, AgyNativeStep } from './transcript';

afterEach(() => vi.restoreAllMocks());

/** Drive the real permission bridge and input controller with rendered pages
 * and durable responses; the fake terminal retains answers across Back. */
function questionFlow(questions: AgyNativeQuestion[], writeInPages: boolean[]) {
    const native = new NativeAgyProcess('/tmp', { permissionMode: 'request-review' }, '42c2e6b6-efca-4b44-85bb-746e6ef993ad');
    let row: AgyNativeStep = {
        index: 2, type: 132, status: 9, terminal: false, failed: false, invalidated: false,
        createdAt: 0, executionId: 'run', userText: '', interrupting: false, text: '', thinking: '',
        messageId: '', model: '', error: '',
        tool: { id: 'call-question', name: 'ask_question', input: { questions: [] }, summary: '', output: '' },
        permission: { kind: 'question', variant: 22, action: 'ask_question', target: questions[0]!.question,
            description: '', reason: '', questions },
    };
    const responses: AgyNativeQuestionDecision['responses'] = questions.map(() => ({
        selectedOptionIds: [], writeInResponse: '', skipped: false,
    }));
    const selections = questions.map(() => 1);
    let page = 0;
    const paint = () => {
        const screen = new AgyTerminalScreen(100, 30);
        const labels = questions[page]!.options.map(option => option.text);
        if (writeInPages[page]) labels.push('Write-in...');
        screen.write([
            `Question ${page + 1}/${questions.length}: ${questions[page]!.question}`,
            ...labels.map((label, index) => `${selections[page] === index + 1 ? '>' : ' '} ${index + 1}. ${label}`),
            '↑/↓ Navigate · ← Back · enter Submit · esc Skip',
        ].join('\n').replace(/\r\n?|\n/g, '\r\n'));
        native.state = readAgyTerminalState(screen);
    };
    paint();
    vi.spyOn(AgentPtyManager.prototype, 'isRunning', 'get').mockReturnValue(true);
    vi.spyOn(AgentPtyManager.prototype, 'write').mockImplementation(key => {
        if (key === '\x1b[A') selections[page] = selections[page]! - 1;
        else if (key === '\x1b[B') selections[page] = selections[page]! + 1;
        else if (key === '\x1b[D') {
            expect(page).toBeGreaterThan(0);
            page--;
        } else if (key === '\r' || key === '\x1b') {
            const option = questions[page]!.options[selections[page]! - 1];
            responses[page] = {
                selectedOptionIds: key === '\x1b' ? [] : [option!.id],
                writeInResponse: '', skipped: key === '\x1b',
            };
            page++;
            if (page === questions.length) {
                row = { ...row, status: 3, terminal: true, permission: undefined,
                    questionDecision: { cancelled: false, responses: structuredClone(responses) } };
                native.state = { kind: 'prompt', busy: true, mode: 'default', editor: '', footer: 'esc to cancel', lines: [] };
                return;
            }
        } else {
            throw new Error(`Unexpected question keystroke: ${JSON.stringify(key)}`);
        }
        paint();
    });

    let state: AgentState = {};
    const rpcHandlers = new Map<string, (params: unknown) => unknown>();
    const client: PermissionHandlerClient = {
        updateAgentState(fn) { state = fn(state); },
        rpcHandlerManager: {
            registerHandler<TRequest, TResponse>(method: string, handler: (params: TRequest) => TResponse | Promise<TResponse>) {
                // RPC dispatch passes wire values to a handler registered with its own request type.
                rpcHandlers.set(method, params => handler(params as TRequest));
            },
        },
    };
    const errors = vi.fn();
    const handler = new AgyPtyPermissionHandler(client, native, {
        read: async from => row.index >= from ? [row] : [],
        readIndices: async indices => indices.includes(row.index) ? [row] : [],
        maxIndex: async () => row.index,
        close() {},
    }, () => true, async () => {}, errors);
    const rpc = rpcHandlers.get(RPC_METHODS.Permission)!;
    const sync = () => handler.sync([row], row.index);
    sync();
    return {
        native, errors, sync,
        state: () => state,
        decision: () => row.questionDecision,
        async reply(approved: boolean, answers?: Record<string, string[]>) {
            const ids = Object.keys(state.requests ?? {});
            expect(ids).toHaveLength(1);
            const id = ids[0]!;
            await rpc({ id, approved, answers });
            return state.completedRequests?.[id];
        },
    };
}

const recoveryQuestions: AgyNativeQuestion[] = [
    { question: 'First?', options: [{ id: '1', text: 'Alpha' }, { id: '2', text: 'Beta' }], multiSelect: false },
    { question: 'Second?', options: [{ id: '1', text: 'Yes' }, { id: '2', text: 'No' }], multiSelect: false },
];

describe('native Antigravity question flow', () => {
    it('applies revised earlier answers after re-offering a partially answered form', async () => {
        const flow = questionFlow(recoveryQuestions, [true, false]);
        expect(await flow.reply(true, { '0': ['Alpha'], '1': ['Custom second answer'] }))
            .toMatchObject({ status: 'canceled' });
        expect(flow.native.state.question?.index).toBe(2);
        flow.sync();

        expect(await flow.reply(true, { '0': ['Beta'], '1': ['No'] }))
            .toMatchObject({ status: 'approved', answers: { '0': ['Beta'], '1': ['No'] } });
        expect(flow.decision()?.responses.map(response => response.selectedOptionIds)).toEqual([['2'], ['2']]);
        expect(flow.errors).not.toHaveBeenCalled();
    });

    it('clears earlier answers when Skip is chosen on a recovered form', async () => {
        const flow = questionFlow(recoveryQuestions, [true, false]);
        await flow.reply(true, { '0': ['Alpha'], '1': ['Custom second answer'] });
        expect(flow.native.state.question?.index).toBe(2);
        flow.sync();

        const completed = await flow.reply(false);
        expect(completed).toMatchObject({ status: 'denied', decision: 'denied' });
        expect(completed?.answers).toBeUndefined();
        expect(flow.decision()?.responses).toEqual([
            { selectedOptionIds: [], writeInResponse: '', skipped: true },
            { selectedOptionIds: [], writeInResponse: '', skipped: true },
        ]);
        expect(flow.errors).not.toHaveBeenCalled();
    });

    it.each([
        ['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['blank line and indentation', ' \n\n  \t'],
    ])('offers and answers questions with %s in the prompt and option', async (_name, separator) => {
        const question = `Choose output:${separator}Where should it be saved?`;
        const option = `Save locally${separator}Use the project directory`;
        const flow = questionFlow([
            { question, options: [{ id: '1', text: option }], multiSelect: false },
        ], [false]);

        expect(Object.values(flow.state().requests ?? {})).toHaveLength(1);
        expect(await flow.reply(true, { '0': [option] }))
            .toMatchObject({ status: 'approved', answers: { '0': [option] } });
        expect(flow.errors).not.toHaveBeenCalled();
    });
});
