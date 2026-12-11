import { BasePermissionHandler, type PendingPermissionRequest, type PermissionCompletion, type PermissionHandlerClient } from '@/modules/common/permission/BasePermissionHandler';
import { isObject } from '@hapi/protocol';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { QUESTION_TOOL_NAME } from '../agyQuestion';
import { normalizeAgyTool } from '../messages';
import type { AgyNativeQuestion, AgyNativeQuestionDecision, AgyNativeStep, AgyTranscriptSource } from './transcript';
import type { AgyPermissionDecision, AgyProcess, AgyQuestionAnswerPlan } from './nativeProcess';
import { AgyQuestionWriteInUnsupportedError, conversationPermissionOption, permissionOption } from './nativeProcess';
import { matchesWrappedSegments, MCP_CONFIRMATION_QUESTION, type AgyTerminalPermission, type AgyTerminalQuestion } from './terminalState';

type Response = {
    id: string;
    approved: boolean;
    decision?: AgyPermissionDecision | 'abort';
    reason?: string;
    answers?: Record<string, unknown>;
};
type PermissionEntry = { kind: 'permission'; step: AgyNativeStep; menu: AgyTerminalPermission; signature: string };
type QuestionEntry = { kind: 'question'; step: AgyNativeStep; questions: AgyNativeQuestion[]; allowWriteIn: Array<boolean | undefined>; signature: string };
type Request = PermissionEntry | QuestionEntry;

function signature(step: AgyNativeStep): string {
    return JSON.stringify([step.index, step.tool?.id, step.tool?.name, step.tool?.input, step.permission, step.decision?.ordinal]);
}

function confirmsConversationGrant(request: PermissionEntry, target: string, receipt: NonNullable<AgyNativeStep['decision']>): boolean {
    // agy can record PERMISSION_SCOPE_CONVERSATION (2), or omit the scope
    // and return persist_grants.allow for the selected conversation option.
    const scope = receipt.scope ?? 0;
    if (scope !== 0 && scope !== 2) return false;
    const rules = receipt.allowRules ?? [];
    if (!rules.length) return scope === 2;
    const resource = request.step.permission!;
    // File preview paths can be workspace-relative while native rules are absolute.
    return rules.includes(`${resource.action}(${target})`)
        || (isFileConfirmationMenu(request.menu) && rules.includes(`${resource.action}(${resource.target})`));
}

function presentation(step: AgyNativeStep) {
    return normalizeAgyTool({ type: 'tool_call', id: step.tool!.id, name: step.tool!.name, input: step.tool!.input, status: 'pending' });
}

function normalizePathForCompare(value: string): string {
    const normalized = normalize(value);
    if (normalized.length <= 1 || /^[a-zA-Z]:\\$/.test(normalized)) return normalized;
    return normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

function isFileConfirmationMenu(menu: AgyTerminalPermission): boolean {
    return menu.question === 'Accept this file edit?'
        || menu.question === 'Allow creation of this file?'
        || menu.question === 'Allow access to this file?';
}

function isCommandConfirmationMenu(menu: AgyTerminalPermission): boolean {
    return menu.question === 'Run this command?';
}

function matchesActionKind(step: AgyNativeStep, menu: AgyTerminalPermission): boolean {
    const action = step.permission?.action ?? '';
    const toolName = step.tool?.name ?? '';
    if (menu.question === MCP_CONFIRMATION_QUESTION || action === 'mcp') {
        return menu.question === MCP_CONFIRMATION_QUESTION && action === 'mcp';
    }
    if (isFileConfirmationMenu(menu)) {
        return action !== 'command' && toolName !== 'run_command';
    }
    if (isCommandConfirmationMenu(menu)) {
        return action === 'command' || toolName === 'run_command';
    }
    return true;
}

function matchesResolvedFilePath(stepTarget: string, menuTarget: string, cwd?: string): boolean {
    if (!stepTarget || !menuTarget) return false;
    const expected = normalizePathForCompare(stepTarget);
    if (menuTarget.startsWith('~/') || (sep === '\\' && menuTarget.startsWith('~\\'))) {
        return normalizePathForCompare(join(homedir(), menuTarget.slice(2))) === expected;
    }
    if (isAbsolute(menuTarget)) {
        return normalizePathForCompare(menuTarget) === expected;
    }
    if (!cwd) return false;
    return normalizePathForCompare(resolve(cwd, menuTarget)) === expected;
}

function matchesPermissionTarget(
    step: AgyNativeStep,
    menu: AgyTerminalPermission,
    cwd?: string
): boolean {
    if (!matchesActionKind(step, menu)) return false;
    const stepTarget = step.permission?.target ?? '';
    if (!stepTarget || !menu.target) return false;
    // Permission decisions require a lossless target match (VT soft wraps are
    // unfolded verbatim in logicalLines(), never fuzzy-joined across line breaks).
    if (stepTarget === menu.target) return true;
    // styledFilePreview displays workspace-relative paths while the DB records the
    // absolute path. Resolve against the exact session cwd without rewriting
    // literal POSIX backslashes or collapsing whitespace.
    if (isFileConfirmationMenu(menu) && matchesResolvedFilePath(stepTarget, menu.target, cwd)) {
        return true;
    }
    return false;
}

function matchesQuestionDialog(questions: readonly AgyNativeQuestion[], dialog: AgyTerminalQuestion): boolean {
    if (questions.length !== dialog.total) return false;
    const current = questions[dialog.index - 1];
    if (!current) return false;
    if (current.multiSelect !== dialog.multiSelect) return false;
    const liveOptions = dialog.options.filter(option => !option.writeIn);
    if (liveOptions.length !== current.options.length) return false;
    for (let i = 0; i < current.options.length; i++) {
        const live = liveOptions[i]!;
        const segments = live.segments?.length ? live.segments : [live.text.trim()];
        if (live.index !== i + 1 || !matchesWrappedSegments(current.options[i]!.text.trim(), segments)) {
            return false;
        }
    }
    const expectedPrompt = current.question.trim();
    const promptSegments = dialog.promptSegments?.length ? dialog.promptSegments : (dialog.prompt.trim() ? [dialog.prompt.trim()] : []);
    if (expectedPrompt && !matchesWrappedSegments(expectedPrompt, promptSegments)) return false;
    return true;
}

function toolInputFreeTextFlags(step: AgyNativeStep): Array<boolean | undefined> {
    const input = step.tool?.input;
    if (!isObject(input)) return [];
    let raw: unknown = input.questions;
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return []; }
    }
    if (!Array.isArray(raw)) return [];
    return raw.map(entry => {
        if (!isObject(entry)) return undefined;
        if (typeof entry.allowFreeText === 'boolean') return entry.allowFreeText;
        if (typeof entry.allow_free_text === 'boolean') return entry.allow_free_text;
        return undefined;
    });
}

function resolveQuestionWriteInFlags(
    step: AgyNativeStep,
    questions: readonly AgyNativeQuestion[],
    dialog: AgyTerminalQuestion,
    observed?: ReadonlyMap<number, boolean>
): Array<boolean | undefined> {
    const inputFlags = toolInputFreeTextFlags(step);
    const liveHasWriteIn = dialog.options.some(option => option.writeIn);
    const liveIndex = dialog.index - 1;
    return questions.map((question, index) => {
        if (index === liveIndex) return liveHasWriteIn;
        if (observed?.has(index)) return observed.get(index);
        if (typeof question.allowFreeText === 'boolean') return question.allowFreeText;
        if (typeof inputFlags[index] === 'boolean') return inputFlags[index]!;
        // Keep unobserved/undeclared capability as unknown (undefined) rather than
        // assuming either choice-only or inheriting another page's setting.
        return undefined;
    });
}

export function questionCardInputFromNative(
    questions: readonly AgyNativeQuestion[],
    allowFreeText?: boolean | readonly (boolean | undefined)[]
) {
    return {
        questions: questions.map((question, index) => {
            const flag = Array.isArray(allowFreeText)
                ? allowFreeText[index]
                : typeof allowFreeText === 'boolean'
                    ? allowFreeText
                    : question.allowFreeText;
            return {
                question: question.question,
                header: null,
                options: question.options.map(option => ({ label: option.text, description: null })),
                multiSelect: question.multiSelect,
                ...(flag !== undefined ? { allowFreeText: flag } : {}),
            };
        }),
    };
}

function readAnswerValues(answer: unknown): string[] {
    const values = Array.isArray(answer)
        ? answer
        : isObject(answer) && Array.isArray(answer.answers) ? answer.answers : [];
    return values
        .filter((value): value is string => typeof value === 'string')
        .map(value => value.trim())
        .filter(value => value.length > 0);
}

function recordedAnswersFromDecision(
    questions: readonly AgyNativeQuestion[],
    decision: AgyNativeQuestionDecision
): Record<string, string[]> | undefined {
    const recorded: Record<string, string[]> = {};
    questions.forEach((question, index) => {
        const entry = decision.responses[index];
        if (!entry || entry.skipped) return;
        const values: string[] = [];
        for (const optionId of entry.selectedOptionIds) {
            const option = question.options.find(candidate => candidate.id === optionId);
            const label = (option?.text ?? optionId).trim();
            if (label) values.push(label);
        }
        const writeIn = entry.writeInResponse.trim();
        if (writeIn) values.push(writeIn);
        if (values.length > 0) recorded[String(index)] = values;
    });
    return Object.keys(recorded).length > 0 ? recorded : undefined;
}

function buildQuestionAnswerPlan(
    questions: readonly AgyNativeQuestion[],
    answers: Record<string, unknown> | undefined,
    allowWriteIn?: readonly (boolean | undefined)[]
): AgyQuestionAnswerPlan[] {
    return questions.map((question, index) => {
        const expectedOptions = question.options.map(option => option.text.trim());
        // Only suppress write-ins when a page is explicitly known to be choice-only (false).
        // Unknown (undefined) capability preserves user write-ins for runtime verification.
        const canWriteIn = allowWriteIn ? allowWriteIn[index] !== false : true;
        const values = readAnswerValues(answers?.[String(index)]);
        if (values.length === 0) return { optionIndices: [], expectedOptions, skip: true };
        const optionIndices: number[] = [];
        const writeInParts: string[] = [];
        for (const value of values) {
            // HAPI question cards send option labels and custom text (never internal
            // numeric IDs), so match labels only and keep unmatched values as write-ins.
            const optionIndex = question.options.findIndex(option => option.text.trim() === value);
            if (optionIndex >= 0) {
                if (!optionIndices.includes(optionIndex)) optionIndices.push(optionIndex);
            } else if (canWriteIn) {
                writeInParts.push(value);
            }
        }
        return {
            optionIndices,
            expectedOptions,
            ...(writeInParts.length > 0 ? { writeIn: writeInParts.join(', ') } : {}),
            ...(optionIndices.length === 0 && writeInParts.length === 0 ? { skip: true } : {}),
        };
    });
}

/** Native Auto remains in charge of automatic decisions. Only actual native
 * WAITING requests with a matching live dialog enter HAPI's approval/question flow. */
export class AgyPtyPermissionHandler extends BasePermissionHandler<Response, void> {
    private readonly requests = new Map<string, Request>();
    private readonly responding = new Set<string>();
    private readonly sessionApprovals = new Set<string>();
    private readonly observedQuestionWriteIn = new Map<string, Map<number, boolean>>();
    private scanFromIndex: number | null = null;
    private closed = false;

    constructor(client: PermissionHandlerClient, private readonly process: AgyProcess, private readonly transcript: AgyTranscriptSource,
        private readonly isActive: () => boolean, private readonly abortTurn: () => Promise<void>, private readonly onError: (error: Error) => void,
        private readonly cwd?: string) {
        super(client);
    }

    get pending(): boolean { return this.requests.size > 0 || this.responding.size > 0; }

    private grantKey(step: AgyNativeStep): string {
        return JSON.stringify([step.tool!.name, step.tool!.input, step.permission!.action, step.permission!.target]);
    }

    sync(steps: Iterable<AgyNativeStep>, fromIndex?: number): void {
        if (this.closed) return;
        const allSteps = [...steps];
        this.scanFromIndex = fromIndex ?? (allSteps.length > 0 ? Math.min(...allSteps.map(step => step.index)) : null);
        const waiting = allSteps.filter(step => step.status === 9 && step.permission && step.tool);
        for (const [id, request] of this.requests) {
            if (this.responding.has(id)) continue;
            if (!waiting.some(step => signature(step) === request.signature)) {
                this.cancel(id, request.kind === 'question' ? 'Antigravity withdrew this question' : 'Antigravity withdrew this approval');
            }
        }
        if (!this.isActive()) return;

        if (this.process.state.kind === 'question' && this.process.state.question) {
            const dialog = this.process.state.question;
            const matching = waiting.filter(step => step.permission?.kind === 'question'
                && Boolean(step.permission.questions?.length)
                && matchesQuestionDialog(step.permission.questions!, dialog));
            if (matching.length !== 1) return;
            const step = matching[0]!;
            const sig = signature(step);
            const observed = this.observedQuestionWriteIn.get(sig) ?? new Map<number, boolean>();
            const pageIndex = dialog.index - 1;
            const liveHasWriteIn = dialog.options.some(option => option.writeIn);
            const prevObserved = observed.get(pageIndex);
            observed.set(pageIndex, liveHasWriteIn);
            this.observedQuestionWriteIn.set(sig, observed);

            const questions = step.permission!.questions!;
            const allowWriteIn = resolveQuestionWriteInFlags(step, questions, dialog, observed);
            const existing = [...this.requests.entries()].find(([, request]) => request.signature === sig);
            if (existing) {
                const [existingId, existingReq] = existing;
                if (existingReq.kind === 'question' && prevObserved !== liveHasWriteIn && !this.responding.has(existingId)) {
                    existingReq.allowWriteIn = allowWriteIn;
                    const updatedInput = questionCardInputFromNative(questions, allowWriteIn);
                    const pendingEntry = this.pendingRequests.get(existingId);
                    if (pendingEntry) pendingEntry.input = updatedInput;
                    this.client.updateAgentState(currentState => {
                        const existingAgentReq = currentState.requests?.[existingId];
                        if (!existingAgentReq) return currentState;
                        return {
                            ...currentState,
                            requests: {
                                ...currentState.requests,
                                [existingId]: { ...existingAgentReq, arguments: updatedInput },
                            },
                        };
                    });
                }
                return;
            }
            const id = `agy-question-${randomUUID()}`;
            this.requests.set(id, { kind: 'question', step, questions, allowWriteIn, signature: sig });
            this.addPendingRequest(id, QUESTION_TOOL_NAME, questionCardInputFromNative(questions, allowWriteIn), { resolve: () => {}, reject: () => {} }, step.tool!.id);
            return;
        }

        const menu = this.process.state.permission;
        if (this.process.state.kind !== 'permission' || !menu) return;
        const matching = waiting.filter(step => step.permission?.kind === 'permission'
            && matchesPermissionTarget(step, menu, this.cwd));
        if (matching.length !== 1 || permissionOption(menu, 'approved') === null || permissionOption(menu, 'denied') === null) return;
        const step = matching[0]!;
        if ([...this.requests.values()].some(request => request.signature === signature(step))) return;
        // A resumed native tool can reuse its call ID. A fresh reply ID prevents
        // an old button click from answering a new process's request.
        const id = `agy-permission-${randomUUID()}`;
        const request: PermissionEntry = { kind: 'permission', step, menu, signature: signature(step) };
        this.requests.set(id, request);
        const tool = presentation(step);
        this.addPendingRequest(id, tool.name, tool.input, { resolve: () => {}, reject: () => {} }, step.tool!.id);
        // A remembered one-time choice must never select a newly offered broader native rule.
        if (this.sessionApprovals.has(this.grantKey(step)) && permissionOption(menu, 'approved_for_session') === null) {
            this.pendingRequests.delete(id);
            void this.handlePermissionResponse({ id, approved: true, decision: 'approved_for_session' },
                { toolName: tool.name, input: tool.input, resolve: () => {}, reject: () => {} })
                .then(completion => this.finalizeRequest(id, completion));
        }
    }

    private async readStepsFrom(fromIndex: number): Promise<AgyNativeStep[]> {
        const collected: AgyNativeStep[] = [];
        let cursor = fromIndex;
        while (true) {
            const page = await this.transcript.read(cursor);
            collected.push(...page);
            if (page.length < 512) break;
            const last = page[page.length - 1]!.index;
            if (last < cursor) break;
            cursor = last + 1;
        }
        return collected;
    }

    private async current(
        request: Request,
        live?: { menu?: AgyTerminalPermission; dialog?: AgyTerminalQuestion }
    ): Promise<boolean> {
        if (this.closed || !this.isActive() || this.process.failure) return false;
        const fromIndex = Math.min(this.scanFromIndex ?? request.step.index, request.step.index);
        const steps = await this.readStepsFrom(fromIndex);
        const step = steps.find(candidate => candidate.index === request.step.index);
        if (!step || signature(step) !== request.signature || step.status !== 9) return false;
        const waiting = steps.filter(candidate => candidate.status === 9 && candidate.permission && candidate.tool);
        if (request.kind === 'permission') {
            const menu = live?.menu ?? this.process.state.permission;
            if (this.process.state.kind !== 'permission' || !menu || menu.identity !== request.menu.identity) return false;
            const matching = waiting.filter(candidate => candidate.permission?.kind === 'permission'
                && matchesPermissionTarget(candidate, menu, this.cwd));
            return matching.length === 1 && matching[0]!.index === request.step.index;
        }
        const dialog = live?.dialog ?? this.process.state.question;
        if (this.process.state.kind !== 'question' || !dialog) return false;
        const matching = waiting.filter(candidate => candidate.permission?.kind === 'question'
            && Boolean(candidate.permission.questions?.length)
            && matchesQuestionDialog(candidate.permission.questions!, dialog));
        return matching.length === 1 && matching[0]!.index === request.step.index;
    }

    protected async handlePermissionResponse(response: Response, pending: PendingPermissionRequest<void>): Promise<PermissionCompletion> {
        const request = this.requests.get(response.id);
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied');
        if (!request || this.responding.has(response.id)) return { status: 'canceled', decision: 'abort' };
        this.responding.add(response.id);
        let preserveObserved = false;
        try {
            if (!await this.current(request)) return { status: 'canceled', decision: 'abort' };
            if (decision === 'abort') {
                await this.abortTurn();
                return { status: 'canceled', decision: 'abort', reason: response.reason };
            }
            if (request.kind === 'question') {
                const approved = decision === 'approved' || decision === 'approved_for_session';
                const plan = approved
                    ? buildQuestionAnswerPlan(request.questions, response.answers, request.allowWriteIn)
                    : request.questions.map(question => ({
                        optionIndices: [],
                        expectedOptions: question.options.map(option => option.text.trim()),
                        skip: true,
                    }));
                await this.process.answerQuestion(plan, liveDialog => this.current(request, { dialog: liveDialog }));
                const deadline = Date.now() + 5_000;
                while (!this.closed && this.isActive() && !this.process.failure && Date.now() < deadline) {
                    const steps = await this.transcript.read(request.step.index);
                    const step = steps.find(candidate => candidate.index === request.step.index);
                    if (!step || step.tool?.id !== request.step.tool?.id) break;
                    if (step.questionDecision) {
                        if (step.questionDecision.cancelled) {
                            return decision === 'denied'
                                ? { status: 'denied', decision: 'denied', reason: response.reason }
                                : { status: 'canceled', decision: 'abort', reason: response.reason ?? 'Antigravity canceled this question' };
                        }
                        const recorded = recordedAnswersFromDecision(request.questions, step.questionDecision);
                        if (!approved && recorded) {
                            return {
                                status: 'canceled', decision: 'abort',
                                reason: 'Antigravity retained answers while skipping this question',
                            };
                        }
                        if (!recorded) {
                            return { status: 'denied', decision: 'denied', reason: response.reason };
                        }
                        return { status: 'approved', decision: 'approved', reason: response.reason, answers: recorded };
                    }
                    if (step.terminal || step.status !== 9) {
                        return { status: 'canceled', decision: 'abort', reason: step.error || 'Native question was canceled' };
                    }
                    await this.process.waitForChange();
                }
                throw new Error('Antigravity did not confirm this question answer');
            }
            const approved = decision === 'approved' || decision === 'approved_for_session';
            const conversationOption = decision === 'approved_for_session' ? conversationPermissionOption(request.menu) : null;
            const nativeDecision = decision === 'approved_for_session' && !conversationOption
                ? 'approved' : decision;
            const checkDenial = await this.process.respond(request.menu, nativeDecision, liveMenu => this.current(request, { menu: liveMenu }), request.step.index);
            // A key write is not a recorded native approval. Confirm it once;
            // an uncertain decision is never sent again automatically.
            const deadline = Date.now() + 5_000;
            while (!this.closed && this.isActive() && !this.process.failure && Date.now() < deadline) {
                const steps = await this.transcript.read(request.step.index);
                const step = steps.find(candidate => candidate.index === request.step.index);
                if (!step || step.tool?.id !== request.step.tool?.id) break;
                if (step.decision && step.decision.ordinal > (request.step.decision?.ordinal ?? 0)) {
                    if (step.decision.approved !== approved) break;
                    if (conversationOption && !confirmsConversationGrant(request, conversationOption.target, step.decision)) {
                        return { status: 'approved', decision: 'approved', reason: 'Antigravity approved this call without confirming a conversation grant' };
                    }
                    if (decision === 'approved_for_session' && !conversationOption) this.sessionApprovals.add(this.grantKey(request.step));
                    return { status: approved ? 'approved' : 'denied', decision, reason: response.reason };
                }
                if (!approved && step.status === 6 && checkDenial && await checkDenial().catch(() => false)) {
                    return { status: 'denied', decision: 'denied', reason: response.reason };
                }
                await this.process.waitForChange();
            }
            throw new Error('Antigravity did not confirm this approval decision');
        } catch (error) {
            if (request.kind === 'question' && error instanceof AgyQuestionWriteInUnsupportedError) {
                // Keep the turn alive and record this page as choice-only so the next
                // sync re-offers the still-waiting native page without custom text.
                const observed = this.observedQuestionWriteIn.get(request.signature) ?? new Map<number, boolean>();
                observed.set(error.pageIndex, false);
                this.observedQuestionWriteIn.set(request.signature, observed);
                preserveObserved = true;
                return {
                    status: 'canceled',
                    decision: 'abort',
                    reason: `Question ${error.pageIndex + 1} does not accept custom text; choose one of the listed options`,
                };
            }
            // A withdrawn request or a late click must not stop a newer native
            // operation. Report failures only while this exact request survives.
            if (await this.current(request).catch(() => false)) {
                this.onError(error instanceof Error ? error : new Error(String(error)));
            }
            return { status: 'canceled', decision: 'abort', reason: request.kind === 'question' ? 'Native question answer could not be confirmed' : 'Native approval could not be confirmed' };
        } finally {
            this.requests.delete(response.id);
            this.responding.delete(response.id);
            if (request.kind === 'question' && !preserveObserved) this.observedQuestionWriteIn.delete(request.signature);
            pending.resolve();
        }
    }

    protected handleMissingPendingResponse(): void {}

    private cancel(id: string, reason: string): void {
        const req = this.requests.get(id);
        if (req?.kind === 'question') this.observedQuestionWriteIn.delete(req.signature);
        this.requests.delete(id);
        this.pendingRequests.delete(id);
        this.finalizeRequest(id, { status: 'canceled', reason, decision: 'abort' });
    }

    cancelAll(reason: string): void {
        this.scanFromIndex = null;
        this.observedQuestionWriteIn.clear();
        for (const id of [...this.requests.keys()]) this.cancel(id, reason);
    }

    close(): void {
        this.closed = true;
        this.sessionApprovals.clear();
        this.cancelAll('Antigravity process stopped');
    }
}
