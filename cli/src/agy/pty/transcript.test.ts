import { describe, expect, it } from 'vitest';
import { AgyTranscriptCursor, decodeAgyExecutionFailure, decodeAgyStep, matchesAgyReceipt, type AgyNativeStep } from './transcript';

function varint(value: number): number[] {
    const result: number[] = [];
    do { const next = value % 128; value = Math.floor(value / 128); result.push(next | (value ? 128 : 0)); } while (value);
    return result;
}
const number = (field: number, value: number) => Uint8Array.from([...varint(field * 8), ...varint(value)]);
const message = (field: number, ...parts: Uint8Array[]) => {
    const bytes = parts.flatMap(part => [...part]);
    return Uint8Array.from([...varint(field * 8 + 2), ...varint(bytes.length), ...bytes]);
};
const string = (field: number, value: string) => message(field, new TextEncoder().encode(value));
const decode = (...parts: Uint8Array[]) => decodeAgyStep({ idx: 3, step_type: 132, status: 9, step_format: 0,
    step_payload: Uint8Array.from(parts.flatMap(part => [...part])) });

describe('native Antigravity trajectory', () => {
    it('reads retry and final ERROR_MESSAGE details from field 24.3', () => {
        const retry = 'API error (attempt 1): stream idle timeout';
        const summary = 'Agent execution terminated due to error.';
        const cause = 'agent executor error: stream idle timeout';
        const error = (...details: Uint8Array[]) => decode(number(1, 17), number(4, 3), message(24, message(3, ...details)));
        expect(error(string(2, retry)).error).toBe(retry);
        expect(error(string(1, summary), string(2, cause), string(3, 'long stack trace'), string(9, cause)).error)
            .toBe(`${summary}\n${cause}`);
        expect(error(string(1, cause), string(2, cause)).error).toBe(cause);
        expect(error(string(3, 'full error')).error).toBe('full error');
        expect(error(string(9, 'model error')).error).toBe('model error');
        expect(decode(number(1, 17), message(31, string(2, 'step error'))).error).toBe('step error');
    });

    it('identifies a failed executor by its termination reason, execution ID and last step', () => {
        const metadata = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap(part => [...part]));
        expect(decodeAgyExecutionFailure(metadata(number(1, 1), number(3, 393), string(9, 'run'))))
            .toEqual({ executionId: 'run', lastStepIndex: 393 });
        expect(decodeAgyExecutionFailure(metadata(number(1, 1), string(9, 'first-step'))))
            .toEqual({ executionId: 'first-step', lastStepIndex: 0 });
        expect(decodeAgyExecutionFailure(metadata(number(1, 4), number(3, 393), string(9, 'run')))).toBeNull();
        expect(decodeAgyExecutionFailure(metadata(number(1, 1), number(3, 393)))).toBeNull();
    });

    it('detects terminal execution failure only when the diagnostic follows last_step_idx for the active receipt', async () => {
        const receipt = { ...decode(number(1, 14), number(4, 3), message(5, string(12, 'run-1')), message(19, string(2, 'hi'))), index: 0 };
        const retry = { ...decode(number(1, 17), number(4, 3), message(5, string(12, 'run-1')), message(24, message(3, string(2, 'retry')))), index: 1 };
        const fatal = { ...decode(number(1, 17), number(4, 3), message(24, message(3, string(1, 'fatal')))), index: 2 };
        let failure: { executionId: string; lastStepIndex: number } | null = { executionId: 'run-1', lastStepIndex: 1 };
        const rows: AgyNativeStep[] = [receipt, retry];
        const source = {
            maxIndex: async () => rows.at(-1)!.index,
            read: async (from: number) => rows.filter(row => row.index >= from),
            latestExecutionFailure: async () => failure,
            close() {},
        };
        const cursor = new AgyTranscriptCursor(source, 0);
        await cursor.refresh();
        expect(await cursor.endedWithError(new Set([0]))).toBe(false);

        rows.push(fatal);
        await cursor.refresh();
        expect(await cursor.endedWithError(new Set([0]))).toBe(true);

        failure = { executionId: 'run-1', lastStepIndex: 0 };
        expect(await cursor.endedWithError(new Set([0]))).toBe(false);

        failure = { executionId: 'other-run', lastStepIndex: 1 };
        expect(await cursor.endedWithError(new Set([0]))).toBe(false);
    });

    it('decodes per-call input, output, cache and thinking without treating execution as a request id', () => {
        const step = decode(number(1, 15), number(4, 3), message(5,
            string(12, 'shared-execution'),
            message(9, number(2, 120), number(3, 50), number(4, 10), number(5, 40),
                string(7, 'request-1'), number(9, 20), number(10, 30), string(11, 'response-1'))));
        expect(step.usage).toEqual({ requestId: 'request-1', inputTokens: 120, outputTokens: 50,
            cacheWriteTokens: 10, cacheReadTokens: 40, thinkingTokens: 20 });
        expect(step.executionId).toBe('shared-execution');
        expect(decode(number(1, 15), message(5, message(9, number(3, 2), string(11, 'response-2')))).usage)
            .toEqual({ requestId: 'response-2', inputTokens: 0, outputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 });
    });

    it('ignores missing, unsafe and non-model usage while preserving the step', () => {
        expect(decode(number(1, 15)).usage).toBeUndefined();
        expect(decode(number(1, 132), message(5, message(9, number(2, 20)))).usage).toBeUndefined();
        for (const counts of [number(2, Number.MAX_SAFE_INTEGER + 1),
            Uint8Array.from([...number(2, Number.MAX_SAFE_INTEGER), ...number(3, 1)]), string(2, 'not a count')]) {
            const step = decode(number(1, 15), message(20, string(1, 'Keep this text')), message(5, message(9, counts)));
            expect(step.text).toBe('Keep this text');
            expect(step.usage).toBeUndefined();
        }
    });

    it('reads a pending approval with the real tool identity before any grant exists', () => {
        const step = decode(number(1, 132), number(4, 9),
            message(5, message(4, string(1, 'call-native'), string(2, 'run_command'), string(3, '{"CommandLine":"echo hello"}'))),
            message(56, message(21, message(1, string(1, 'command'), string(2, 'echo hello')), string(5, 'Print hello'))));
        expect(step).toMatchObject({ terminal: false, tool: { id: 'call-native', name: 'run_command', input: { CommandLine: 'echo hello' } },
            permission: { kind: 'permission', variant: 21, action: 'command', target: 'echo hello' } });
        expect(step.decision).toBeUndefined();
    });

    it('reads once-only allow even when the native scope enum is omitted', () => {
        const step = decode(number(4, 3), message(147, message(2, message(21, number(1, 1)))));
        expect(step).toMatchObject({ terminal: true, failed: false, decision: { approved: true } });
        expect(step.permission).toBeUndefined();
    });

    it('returns the latest permission receipt with the conversation rule recorded by agy', () => {
        const step = decode(number(4, 3),
            message(147, message(2, message(21, number(1, 1), number(2, 1)))),
            message(147, message(2, message(21, number(1, 1), message(4, string(1, 'mcp(hapi/inspect_peer)'))))));
        expect(step.decision).toEqual({ ordinal: 2, approved: true, target: '', scope: undefined, allowRules: ['mcp(hapi/inspect_peer)'] });
    });

    it('does not infer tool success from a result container while it is running', () => {
        const step = decode(number(4, 2), message(140, message(2, message(3, string(1, 'render-only')))));
        expect(step.terminal).toBe(false);
    });

    it('decodes incremental planner text and thinking independently', () => {
        const step = decode(number(1, 15), number(4, 8), message(20, string(1, 'Hel'), string(3, 'Consider the request'), string(6, 'bot-id')));
        expect(step).toMatchObject({ text: 'Hel', thinking: 'Consider the request', messageId: 'bot-id', terminal: false });
    });

    it('requires exact receipts, with the native prefix allowed only in Plan', () => {
        const step = decode(number(1, 14), number(4, 3), message(5, number(33, 1)), message(19, string(2, '/plan hello')));
        expect(step.interrupting).toBe(true);
        expect(matchesAgyReceipt(step, 'hello', 'plan')).toBe(true);
        expect(matchesAgyReceipt(step, 'hello', 'auto')).toBe(false);
        expect(matchesAgyReceipt(step, 'hell', 'plan')).toBe(false);
        expect(matchesAgyReceipt({ ...step, invalidated: true }, 'hello', 'plan')).toBe(false);
    });

    it.each([
        { input: 'hello\n', receipt: 'hello', mode: 'auto' },
        { input: '\n  hello\n    world\n\n', receipt: 'hello\n    world', mode: 'default' },
        { input: '  hello\r\n    world\r\n', receipt: 'hello\n    world', mode: 'auto' },
        { input: 'hello\n    world', receipt: '\nhello\r\n    world\n', mode: 'default' },
        { input: '\n  hello\n    world\n\n', receipt: '/plan hello\n    world', mode: 'plan' },
        { input: '\n  hello\n    world\n\n', receipt: '/plan \n  hello\n    world', mode: 'plan' },
        { input: `  ${'line\n'.repeat(20)}\n`, receipt: `  ${'line\n'.repeat(20).trimEnd()}`, mode: 'auto' },
    ])('matches native boundary whitespace normalization: $mode, $input', ({ input, receipt, mode }) => {
        const step = decode(number(1, 14), number(4, 3), message(19, string(2, receipt)));
        expect(matchesAgyReceipt(step, input, mode)).toBe(true);
    });

    it.each([
        { input: 'hello world', receipt: 'hello  world', mode: 'auto' },
        { input: 'hello\n    world', receipt: 'hello\nworld', mode: 'auto' },
        { input: 'hello\nworld', receipt: 'hello world', mode: 'auto' },
        { input: 'hello\nworld\n', receipt: 'hello', mode: 'auto' },
        { input: 'hello\n', receipt: '/plan hello', mode: 'auto' },
        { input: ' \n', receipt: '', mode: 'auto' },
    ])('rejects receipts with changed or empty content: $input, $receipt', ({ input, receipt, mode }) => {
        const step = decode(number(1, 14), number(4, 3), message(19, string(2, receipt)));
        expect(matchesAgyReceipt(step, input, mode)).toBe(false);
    });

    it('keeps unknown interactions unsupported and handles failed tools without output', () => {
        expect(decode(message(56, message(23))).permission).toMatchObject({ kind: 'unsupported', variant: 23 });
        expect(decode(number(4, 7), message(31, string(1, 'permission denied')))).toMatchObject({ terminal: true, failed: true, error: 'permission denied' });
    });

    it('decodes ask_question requested interactions (variant 22) and completed question responses', () => {
        const q1 = message(1,
            string(1, 'Save location?'),
            message(2, string(1, '1'), string(2, '(Recommended) Auto')),
            message(2, string(1, '2'), string(2, 'Prompt')),
            number(3, 0));
        const q2 = message(1,
            string(1, 'Flags?'),
            message(2, string(1, '1'), string(2, 'Remember')),
            message(2, string(1, '2'), string(2, 'Auto export')),
            number(3, 1));
        const pending = decode(number(1, 132), number(4, 9),
            message(5, message(4, string(1, 'call-q'), string(2, 'ask_question'), string(3, '{"questions":[]}'))),
            message(56, message(22, q1, q2)));
        expect(pending.permission).toEqual({
            kind: 'question',
            variant: 22,
            action: 'ask_question',
            target: 'Save location?',
            description: '',
            reason: '',
            questions: [
                { question: 'Save location?', options: [{ id: '1', text: '(Recommended) Auto' }, { id: '2', text: 'Prompt' }], multiSelect: false },
                { question: 'Flags?', options: [{ id: '1', text: 'Remember' }, { id: '2', text: 'Auto export' }], multiSelect: true },
            ],
        });

        const answered = decode(number(1, 132), number(4, 3),
            message(147, message(2, message(22,
                message(1, string(4, '1')),
                message(1, string(4, '1'), string(4, '2'), string(5, 'custom note')),
                number(2, 0)))));
        expect(answered.questionDecision).toEqual({
            cancelled: false,
            responses: [
                { selectedOptionIds: ['1'], writeInResponse: '', skipped: false },
                { selectedOptionIds: ['1', '2'], writeInResponse: 'custom note', skipped: false },
            ],
        });
    });

    it('rejects unknown storage formats and malformed protobufs', () => {
        expect(() => decodeAgyStep({ idx: 0, step_type: 0, status: 0, step_format: 1, step_payload: new Uint8Array() })).toThrow('Unsupported');
        expect(() => decode(Uint8Array.from([0x9a, 1, 8, 1]))).toThrow('Truncated');
        expect(() => decode(Uint8Array.from([0]))).toThrow('Invalid');
    });

    it.each([
        { name: 'running daemon', tool: 'run_command', status: 2, input: { IsDaemon: true }, settled: true },
        { name: 'running foreground command', tool: 'run_command', status: 2, input: { IsDaemon: false }, settled: false },
        { name: 'string daemon flag', tool: 'run_command', status: 2, input: { IsDaemon: 'true' }, settled: false },
        { name: 'queued daemon', tool: 'run_command', status: 1, input: { IsDaemon: true }, settled: false },
        { name: 'daemon awaiting approval', tool: 'run_command', status: 9, input: { IsDaemon: true }, settled: false },
        { name: 'other running tool', tool: 'write_file', status: 2, input: { IsDaemon: true }, settled: false },
    ])('handles $name without confusing its lifetime with turn completion', async ({ tool, status, input, settled }) => {
        const row = { ...decode(number(1, 132), number(4, status),
            message(5, message(4, string(1, 'native-command'), string(2, tool), string(3, JSON.stringify(input))))), index: 0 };
        const source = { maxIndex: async () => 0, read: async () => [row], close() {} };
        const cursor = new AgyTranscriptCursor(source, 0);
        await cursor.refresh();
        expect(cursor.settled).toBe(settled);
        expect(cursor.steps.get(0)?.terminal).toBe(false);
    });

    it('pages appended rows and revisits an earlier unfinished step in place', async () => {
        const base = decode(number(1, 15), number(4, 3));
        const rows: AgyNativeStep[] = Array.from({ length: 514 }, (_, index) => ({ ...base, index, text: `row-${index}` }));
        rows[1] = { ...rows[1]!, status: 8, terminal: false, text: 'partial' };
        const source = { maxIndex: async () => rows.length - 1, read: async (from: number) => rows.slice(from, from + 512), close() {} };
        const cursor = new AgyTranscriptCursor(source, 1);
        await cursor.refresh();
        expect(cursor.steps.size).toBe(513);
        expect(cursor.steps.has(0)).toBe(false);
        expect(cursor.settled).toBe(false);
        rows[1] = { ...rows[1]!, status: 3, terminal: true, text: 'complete' };
        await cursor.refresh();
        expect(cursor.steps.get(1)?.text).toBe('complete');
        expect(cursor.settled).toBe(true);
    });
});
