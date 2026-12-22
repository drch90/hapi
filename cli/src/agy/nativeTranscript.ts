import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { isObject } from '@hapi/protocol';

type Field = { wire: number; value: Uint8Array | bigint };

/** The native SQLite payload is a complete Step protobuf. Read only the
 * observed fields; signatures and opaque tool payloads are never rendered. */
class Proto {
    readonly fields = new Map<number, Field[]>();
    constructor(bytes: Uint8Array = new Uint8Array()) {
        if (bytes.length > 32 * 1024 * 1024) throw new Error('Antigravity step exceeds the supported size');
        let offset = 0;
        const varint = (): bigint => {
            let value = 0n;
            for (let shift = 0n; shift < 70n; shift += 7n) {
                const byte = bytes[offset++];
                if (byte === undefined) throw new Error('Truncated Antigravity protobuf');
                value |= BigInt(byte & 127) << shift;
                if (byte < 128) return value;
            }
            throw new Error('Invalid Antigravity protobuf varint');
        };
        while (offset < bytes.length) {
            const tag = Number(varint());
            const number = Math.floor(tag / 8);
            const wire = tag & 7;
            if (!Number.isSafeInteger(tag) || number < 1) throw new Error('Invalid Antigravity protobuf field');
            let value: Field['value'];
            if (wire === 0) value = varint();
            else if (wire === 1 || wire === 2 || wire === 5) {
                const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
                if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) throw new Error('Truncated Antigravity protobuf field');
                value = bytes.subarray(offset, offset + length);
                offset += length;
            } else throw new Error(`Unsupported Antigravity protobuf wire type ${wire}`);
            const fields = this.fields.get(number) ?? [];
            fields.push({ wire, value });
            this.fields.set(number, fields);
        }
    }
    bytes(field: number): Uint8Array | undefined {
        const value = this.fields.get(field)?.find(value => value.wire === 2)?.value;
        return value instanceof Uint8Array ? value : undefined;
    }
    message(field: number): Proto { return new Proto(this.bytes(field)); }
    messages(field: number): Proto[] {
        return (this.fields.get(field) ?? []).filter(value => value.wire === 2)
            .map(value => new Proto(value.value as Uint8Array));
    }
    text(field: number): string {
        const bytes = this.bytes(field);
        return bytes ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : '';
    }
    texts(field: number): string[] {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        return (this.fields.get(field) ?? [])
            .filter((entry): entry is { wire: number; value: Uint8Array } => entry.wire === 2 && entry.value instanceof Uint8Array)
            .map(entry => decoder.decode(entry.value));
    }
    number(field: number): number | undefined {
        const value = this.fields.get(field)?.find(value => value.wire === 0)?.value;
        if (typeof value !== 'bigint' || value > BigInt(Number.MAX_SAFE_INTEGER)) return;
        return Number(value);
    }
}

export type AgyNativeQuestion = {
    question: string;
    options: Array<{ id: string; text: string }>;
    multiSelect: boolean;
    allowFreeText?: boolean;
};

export type AgyNativePermission = {
    kind: 'permission' | 'question' | 'unsupported';
    variant: number;
    action: string;
    target: string;
    description: string;
    reason: string;
    questions?: AgyNativeQuestion[];
};

export type AgyNativeQuestionDecision = {
    cancelled: boolean;
    responses: Array<{
        selectedOptionIds: string[];
        writeInResponse: string;
        skipped: boolean;
    }>;
};

export type AgyNativeUsage = {
    requestId: string;
    inputTokens: number;
    outputTokens: number;
    cacheWriteTokens: number;
    cacheReadTokens: number;
    thinkingTokens: number;
};

function decodeUsage(metadata: Proto): AgyNativeUsage | undefined {
    if (!metadata.bytes(9)) return;
    // CortexStepMetadata.model_usage is ModelUsageStats, not context occupancy.
    const usage = metadata.message(9);
    const counts = [2, 3, 4, 5, 9].map(field => usage.fields.has(field) ? usage.number(field) : 0);
    if (counts.some(value => value === undefined)) return;
    const [inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, thinkingTokens] = counts as number[];
    if (!Number.isSafeInteger(inputTokens! + outputTokens! + cacheWriteTokens! + cacheReadTokens!)) return;
    return {
        requestId: usage.text(7) || usage.text(11) || usage.text(12),
        inputTokens: inputTokens!, outputTokens: outputTokens!, cacheWriteTokens: cacheWriteTokens!,
        cacheReadTokens: cacheReadTokens!, thinkingTokens: thinkingTokens!,
    };
}

export type AgyNativeStep = {
    index: number;
    type: number;
    status: number;
    terminal: boolean;
    failed: boolean;
    invalidated: boolean;
    createdAt: number | undefined;
    executionId: string;
    userText: string;
    userTextWithMentions?: string;
    /** Includes opaque protobuf changes when deciding whether SQLite is quiet. */
    revision?: string;
    systemMessage?: string;
    background?: boolean;
    interrupting: boolean;
    text: string;
    thinking: string;
    messageId: string;
    model: string;
    usage?: AgyNativeUsage;
    tool?: { id: string; name: string; input: unknown; summary: string; output: string };
    questions?: AgyNativeQuestion[];
    permission?: AgyNativePermission;
    decision?: { ordinal: number; approved: boolean; target: string; scope?: number; allowRules?: string[] };
    questionDecision?: AgyNativeQuestionDecision;
    error: string;
};

function decodeUserItems(user: Proto): string | undefined {
    const items = user.messages(3);
    if (!items.length) return;
    const parts: string[] = [];
    for (const item of items) {
        // TextOrScopeItem.chunk: text=1, item=2 (ContextScopeItem).
        if (item.bytes(1)) { parts.push(item.text(1)); continue; }
        const scope = item.message(2);
        // ContextScopeItem: file=1, directory=2, file_line_range=10.
        // PathScopeItem carries absolute_path=1 or absolute_uri=5.
        const path = scope.bytes(1) ? scope.message(1) : scope.bytes(2) ? scope.message(2) : null;
        const uri = path?.text(5) || (scope.bytes(10) ? scope.message(10).text(1) : '');
        let reference = uri || path?.text(1);
        if (reference?.startsWith('file:')) {
            try { reference = fileURLToPath(reference); } catch { return; }
        }
        // Unknown scope kinds must not disappear from receipt comparison.
        if (!reference) return;
        parts.push(`@${reference}`);
    }
    return parts.join('');
}

export type AgyNativeRow = {
    idx: number;
    step_type: number;
    status: number;
    step_format: number;
    step_payload: Uint8Array;
};

function decodeStepError(step: Proto, type: number): string {
    if (type === 17) {
        // CortexStepErrorMessage.error contains CortexErrorDetails.
        const details = step.message(24).message(3);
        const summary = details.text(1);
        const cause = details.text(2);
        if (summary && cause && summary !== cause) return `${summary}\n${cause}`;
        const message = summary || cause || details.text(3) || details.text(9);
        if (message) return message;
    }
    const error = step.message(31);
    return error.text(1) || error.text(2) || error.text(3) || error.text(9);
}

function decodeAskQuestionEntries(entries: Proto[]): AgyNativeQuestion[] {
    const questions: AgyNativeQuestion[] = [];
    for (const entry of entries) {
        const question = entry.text(1);
        const options = entry.messages(2)
            .map((option, index) => ({ id: option.text(1) || String(index + 1), text: option.text(2) }))
            .filter(option => option.text.length > 0);
        if (!question && options.length === 0) continue;
        questions.push({ question, options, multiSelect: entry.number(3) === 1 });
    }
    return questions;
}

export function decodeAgyStep(row: AgyNativeRow): AgyNativeStep {
    if (row.step_format !== 0) throw new Error(`Unsupported Antigravity step format: ${row.step_format}`);
    const step = new Proto(row.step_payload);
    const type = step.number(1) ?? row.step_type;
    const status = step.number(4) ?? row.status;
    const metadata = step.message(5);
    const user = step.message(19);
    const userItems = decodeUserItems(user);
    const planner = step.message(20);
    const command = step.message(28);
    const tool = metadata.bytes(29) ? metadata.message(29) : metadata.message(4);
    const created = metadata.message(1);
    const model = metadata.message(24);
    const requested = step.message(56);
    const variant = requested.fields.keys().next().value as number | undefined;
    const spec = requested.message(21);
    const resource = spec.message(1);
    const requestedQuestions = variant === 22
        ? decodeAskQuestionEntries(requested.message(22).messages(1))
        : [];
    const stepQuestions = requestedQuestions.length > 0
        ? requestedQuestions
        : decodeAskQuestionEntries(step.message(154).messages(1));
    const completedResponses = step.messages(147).map(value => value.message(2));
    const permissionResponses = completedResponses.filter(value => value.bytes(21));
    const decision = permissionResponses.at(-1)?.message(21);
    const questionInteraction = completedResponses.find(value => value.bytes(22))?.message(22);
    let input: unknown = tool.text(3);
    if (typeof input === 'string' && input) {
        try { input = JSON.parse(input); } catch { /* Preserve the native argument string for inspection. */ }
    }
    const terminal = [3, 4, 5, 6, 7, 12].includes(status);
    const errorText = decodeStepError(step, type);
    const permission: AgyNativePermission | undefined = status === 9 && variant !== undefined
        ? variant === 21
            ? {
                kind: 'permission',
                variant, action: resource.text(1), target: resource.text(2),
                description: spec.text(5), reason: spec.text(4),
            }
            : variant === 22 && stepQuestions.length > 0
                ? {
                    kind: 'question',
                    variant, action: 'ask_question', target: stepQuestions[0]!.question,
                    description: '', reason: '', questions: stepQuestions,
                }
                : {
                    kind: 'unsupported',
                    variant, action: resource.text(1), target: resource.text(2),
                    description: spec.text(5), reason: spec.text(4),
                }
        : undefined;
    const questionDecision: AgyNativeQuestionDecision | undefined = questionInteraction
        ? {
            cancelled: questionInteraction.number(2) === 1,
            responses: questionInteraction.messages(1).map(entry => ({
                selectedOptionIds: entry.texts(4),
                writeInResponse: entry.text(5),
                skipped: entry.number(6) === 1,
            })),
        }
        : undefined;
    return {
        index: row.idx, type, status, terminal,
        failed: [4, 5, 6, 7, 12].includes(status), invalidated: status === 4 || status === 5,
        createdAt: created.number(1) === undefined ? undefined : created.number(1)! * 1000 + (created.number(2) ?? 0) / 1e6,
        executionId: metadata.text(12),
        userText: user.text(2) || userItems || user.messages(3).map(item => item.text(1)).join(''),
        ...(userItems !== undefined ? { userTextWithMentions: userItems } : {}),
        revision: createHash('sha256').update(row.step_payload).digest('hex'),
        ...(type === 101 ? { systemMessage: step.message(114).text(1) } : {}),
        ...(type === 21 && command.number(32) === 1 ? { background: true } : {}),
        interrupting: metadata.number(33) === 1,
        text: planner.text(8) || planner.text(1),
        thinking: planner.text(3) || planner.text(16),
        messageId: planner.text(6), model: model.text(20) || model.text(8) || model.text(12),
        ...(type === 15 ? { usage: decodeUsage(metadata) } : {}),
        ...(tool.text(1) && tool.text(2) ? { tool: {
            id: tool.text(1), name: tool.text(2), input,
            summary: metadata.text(30),
            output: step.message(140).message(2).text(1) || command.message(21).text(1) || command.message(26).text(1) || errorText,
        } } : {}),
        ...(stepQuestions.length > 0 ? { questions: stepQuestions } : {}),
        ...(permission ? { permission } : {}),
        ...(decision ? { decision: {
            ordinal: permissionResponses.length, approved: decision.number(1) === 1, target: decision.text(6),
            scope: decision.number(2), allowRules: decision.message(4).texts(1),
        } } : {}),
        ...(questionDecision ? { questionDecision } : {}),
        error: errorText,
    };
}

function normalizeReceiptText(text: string): string {
    // Native paste/mention expansion can trim each line and expand tabs.
    // Preserve line boundaries and every non-whitespace character; a truncated
    // paste or a different file must still fail the text comparison.
    return text.replace(/\r\n?/g, '\n').split('\n')
        .map(line => line.replace(/[\t ]+/g, ' ').trim()).join('\n').trim();
}

export function matchesAgyReceipt(step: AgyNativeStep, text: string, mode: string): boolean {
    if (step.type !== 14 || step.invalidated) return false;
    const expected = normalizeReceiptText(text);
    return expected !== '' && [step.userText, step.userTextWithMentions].some(text => {
        if (text === undefined) return false;
        const received = normalizeReceiptText(text);
        const prefixed = text.replace(/\r\n?/g, '\n').trim();
        return received === expected || mode === 'plan' && prefixed.startsWith('/plan ')
            && normalizeReceiptText(prefixed.slice('/plan '.length)) === expected;
    });
}

/** A RUNNING async dispatch may outlive its foreground response. A later
 * terminal planner response is required when native did not mark it daemon. */
export function isAgyBackgroundStep(step: AgyNativeStep, steps: Iterable<AgyNativeStep>): boolean {
    if (step.terminal || step.status !== 2 || step.permission || !step.tool) return false;
    if (step.background || step.tool.name === 'run_command' && isObject(step.tool.input) && step.tool.input.IsDaemon === true) return true;
    if (!['run_command', 'schedule', 'invoke_subagent', 'run_workflow', 'swarm'].includes(step.tool.name)) return false;
    return [...steps].some(next => next.index > step.index && next.type === 15 && next.terminal
        && !next.failed && !next.invalidated && (!step.executionId || !next.executionId || next.executionId === step.executionId));
}

export class AgyTranscriptInitializingError extends Error {}

export function isAgySqliteBusy(error: unknown): boolean {
    const code = isObject(error) ? error.code : undefined;
    return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /SQLITE_BUSY|SQLITE_LOCKED|database is locked/.test(String(error));
}

export function isAgyTranscriptInitializing(error: unknown): boolean {
    const code = isObject(error) ? error.code : undefined;
    return error instanceof AgyTranscriptInitializingError || isAgySqliteBusy(error)
        || code === 'SQLITE_CANTOPEN' || code === 'ENOENT'
        || /SQLITE_CANTOPEN|unable to open database file|no such table: (?:trajectory_meta|steps)\b/.test(String(error));
}

type AgyExecutionFailure = { executionId: string; lastStepIndex: number };

export function decodeAgyExecutionFailure(data: Uint8Array): AgyExecutionFailure | null {
    const metadata = new Proto(data);
    if (metadata.number(1) !== 1) return null; // EXECUTOR_TERMINATION_REASON_ERROR
    const executionId = metadata.text(9);
    // last_step_idx is a proto3 int32. Zero is omitted for the first step.
    return executionId ? { executionId, lastStepIndex: metadata.number(3) ?? 0 } : null;
}

export interface AgyTranscriptSource {
    maxIndex(): Promise<number>;
    read(fromIndex: number): Promise<AgyNativeStep[]>;
    readIndices(indices: readonly number[]): Promise<AgyNativeStep[]>;
    latestExecutionFailure?(): Promise<AgyExecutionFailure | null>;
    title?(): Promise<string | null>;
    close(): void;
}

/** Revisit unfinished rows and the trailing row while reading appended pages.
 * Native steps mutate in place; an append-only cursor would lose streamed text,
 * approval requests and tool completion. */
export class AgyTranscriptCursor {
    readonly steps = new Map<number, AgyNativeStep>();
    private nextIndex: number;
    private readonly snapshots = new Map<number, string>();
    private readonly backgroundSteps = new Set<number>();
    private refreshing: Promise<void> = Promise.resolve();
    revision = 0;
    lastChangedAt = Date.now();
    foregroundChangedAt = Date.now();
    constructor(private readonly source: AgyTranscriptSource, readonly startIndex: number) {
        this.nextIndex = startIndex;
    }

    refresh(all = false, startIndex = this.startIndex): Promise<void> {
        const result = this.refreshing.then(() => this.refreshExclusive(all, Math.max(startIndex, this.startIndex)));
        this.refreshing = result.catch(() => {});
        return result;
    }

    get lastIndex(): number { return this.nextIndex - 1; }

    private record(step: AgyNativeStep, changed: Array<{ previous: AgyNativeStep | undefined; step: AgyNativeStep }>): void {
        const snapshot = step.revision ? `${step.revision}:${step.type}:${step.status}` : JSON.stringify(step);
        const previous = this.steps.get(step.index);
        if (this.snapshots.get(step.index) !== snapshot) {
            this.revision++;
            this.lastChangedAt = Date.now();
            this.snapshots.set(step.index, snapshot);
            changed.push({ previous, step });
        }
        this.steps.set(step.index, step);
        this.nextIndex = Math.max(this.nextIndex, step.index + 1);
    }

    private async refreshExclusive(all: boolean, startIndex: number): Promise<void> {
        if (this.nextIndex > this.startIndex && await this.source.maxIndex() < this.nextIndex - 1) {
            throw new Error('Antigravity rewound the native trajectory during delivery');
        }
        let from = all ? startIndex : Math.max(this.startIndex, this.nextIndex - 1);
        const changed: Array<{ previous: AgyNativeStep | undefined; step: AgyNativeStep }> = [];
        const unfinished = [...this.steps.values()].filter(step => !step.terminal && step.index < from).map(step => step.index);
        if (unfinished.length) {
            const rows = await this.source.readIndices(unfinished);
            if (rows.length !== unfinished.length) throw new Error('Antigravity removed unfinished trajectory steps during delivery');
            for (const step of rows) this.record(step, changed);
        }
        while (true) {
            const page = await this.source.read(from);
            for (const step of page) {
                this.record(step, changed);
            }
            if (page.length < 512) break;
            from = page[page.length - 1]!.index + 1;
        }
        if (changed.length) {
            const allSteps = [...this.steps.values()];
            // Record confirmed background steps before later turns prune their
            // originating planner responses, and drop them once they leave RUNNING.
            for (const step of allSteps) {
                if (!step.terminal && step.status === 2 && !step.permission) {
                    if (isAgyBackgroundStep(step, allSteps)) this.backgroundSteps.add(step.index);
                } else {
                    this.backgroundSteps.delete(step.index);
                }
            }
            // Ongoing stdout/progress writes on an already-running background step
            // must not reset the foreground turn's quiet-settle clock.
            const hasForegroundChange = changed.some(({ previous, step }) =>
                !(previous && !previous.terminal && previous.status === 2
                    && !step.terminal && step.status === 2 && !step.permission
                    && this.backgroundSteps.has(step.index)));
            if (hasForegroundChange) this.foregroundChangedAt = this.lastChangedAt;
        }
    }

    /** Keep unfinished rows and the trailing row for idle wakeups, without
     * retaining/re-emitting the entire history of a long-lived process. */
    prune(): void {
        for (const step of this.steps.values()) {
            if (step.terminal && step.index < this.lastIndex) {
                this.steps.delete(step.index);
                this.snapshots.delete(step.index);
                this.backgroundSteps.delete(step.index);
            }
        }
    }

    async endedWithError(receipts: ReadonlySet<number>): Promise<boolean> {
        if (!receipts.size || !this.source.latestExecutionFailure) return false;
        const receipt = this.steps.get(Math.max(...receipts));
        if (!receipt?.executionId || receipt.invalidated) return false;
        // The executor writes retries inside its execution. Its final diagnostic
        // is a separate ERROR_MESSAGE immediately after last_step_idx, with no
        // execution ID of its own. The step status is DONE for both kinds.
        const diagnostics = [...this.steps.values()].filter(step => step.index > receipt.index
            && step.type === 17 && step.terminal && !step.invalidated && !step.executionId);
        if (!diagnostics.length) return false;
        const failure = await this.source.latestExecutionFailure();
        return failure?.executionId === receipt.executionId
            && diagnostics.some(step => step.index === failure.lastStepIndex + 1);
    }

    get settled(): boolean {
        return this.settledAfter(this.startIndex - 1);
    }

    settledAfter(baseline: number): boolean {
        const steps = [...this.steps.values()].filter(step => step.index > baseline);
        return steps.every(step => step.terminal || isAgyBackgroundStep(step, steps));
    }
}

export class AgyTranscript {
    private db: Database | null = null;
    private summaries: Database | null = null;
    private opening: Promise<void> | null = null;
    private generation = 0;
    constructor(readonly sessionId: string, private readonly directory = join(homedir(), '.gemini', 'antigravity-cli', 'conversations')) {
        if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) throw new Error('Invalid native Antigravity session ID');
    }
    open(): Promise<void> {
        if (this.db) return Promise.resolve();
        this.opening ??= this.openExclusive(this.generation).finally(() => { this.opening = null; });
        return this.opening;
    }
    private async openExclusive(generation: number): Promise<void> {
        const { Database } = await import('bun:sqlite');
        const db = new Database(join(this.directory, `${this.sessionId}.db`), { readonly: true });
        try {
            db.exec('PRAGMA busy_timeout = 100');
            const meta = db.query('SELECT cascade_id FROM trajectory_meta LIMIT 1').get() as { cascade_id: string } | null;
            if (!meta?.cascade_id) throw new AgyTranscriptInitializingError('Antigravity trajectory identity is not committed yet');
            if (meta.cascade_id !== this.sessionId) throw new Error('Antigravity conversation identity does not match its trajectory');
            db.query('SELECT idx FROM steps LIMIT 0').all();
            if (generation !== this.generation) throw new Error('Antigravity transcript closed during initialization');
            this.db = db;
        } catch (error) { db.close(); throw error; }
    }
    async maxIndex(): Promise<number> {
        await this.open();
        const row = this.db!.query('SELECT MAX(idx) AS value FROM steps').get() as { value: number | null };
        return row.value ?? -1;
    }
    async read(fromIndex: number): Promise<AgyNativeStep[]> {
        await this.open();
        const rows = this.db!.query('SELECT idx, step_type, status, step_format, step_payload FROM steps WHERE idx >= ? ORDER BY idx LIMIT 512').all(fromIndex) as AgyNativeRow[];
        return rows.map(decodeAgyStep);
    }
    async readIndices(indices: readonly number[]): Promise<AgyNativeStep[]> {
        if (!indices.length) return [];
        await this.open();
        const result: AgyNativeStep[] = [];
        // Stay below SQLite's variable limit even with many concurrent tools.
        for (let offset = 0; offset < indices.length; offset += 256) {
            const page = indices.slice(offset, offset + 256);
            const rows = this.db!.query(`SELECT idx, step_type, status, step_format, step_payload FROM steps WHERE idx IN (${page.map(() => '?').join(',')}) ORDER BY idx`)
                .all(...page) as AgyNativeRow[];
            result.push(...rows.map(decodeAgyStep));
        }
        return result;
    }
    async latestExecutionFailure(): Promise<AgyExecutionFailure | null> {
        await this.open();
        const row = this.db!.query('SELECT data FROM executor_metadata ORDER BY idx DESC LIMIT 1').get() as { data: Uint8Array | null } | null;
        return row?.data instanceof Uint8Array ? decodeAgyExecutionFailure(row.data) : null;
    }
    async title(): Promise<string | null> {
        try {
            if (!this.summaries) {
                const { Database } = await import('bun:sqlite');
                this.summaries = new Database(join(this.directory, '..', 'conversation_summaries.db'), { readonly: true });
                this.summaries.exec('PRAGMA busy_timeout = 50');
            }
            const row = this.summaries.query('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(this.sessionId) as { title: string } | null;
            return row?.title ?? null;
        } catch { return null; } // Title enrichment must not interrupt delivery.
    }
    close(): void { this.generation++; this.db?.close(); this.db = null; this.summaries?.close(); this.summaries = null; }
}
