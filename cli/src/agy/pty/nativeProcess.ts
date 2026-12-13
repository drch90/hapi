import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentPtyManager } from '@/agent/AgentPtyManager';
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand';
import { createAgyQuotaRecorder } from '@/agent/agyQuotaCache';
import { killProcessTreeByPid } from '@/utils/process';
import { logger } from '@/ui/logger';
import { listAgyModels } from '@/modules/common/agyModels';
import type { AgyMode, PermissionMode } from '../types';
import { AgyIndeterminateDeliveryError, normalizeAgyInput } from './delivery';
import { AgyTerminalScreen, matchesWrappedSegments, MCP_CONFIRMATION_QUESTION, readAgyTerminalState, showsReadyPeerCatalog, type AgyNativeMode, type AgyTerminalPermission, type AgyTerminalQuestion, type AgyTerminalState } from './terminalState';
import { agyStatusLine, expectedAgyModelNames, isAgyStatusReadyForInput, matchesAgyStatusModel, parseAgyNativeStatus, type AgyNativeStatus } from './nativeStatus';

export type AgyQuestionAnswerPlan = {
    /** 0-based indices of options to pick from the question's options list. */
    optionIndices: number[];
    /** Expected ordered non-write-in option labels on this live page. */
    expectedOptions?: readonly string[];
    /** Optional custom write-in answer to enter via the native Write-in row. */
    writeIn?: string;
    /** Skip this question via Escape. */
    skip?: boolean;
};

/** Thrown when a native question page has no Write-in row for a custom answer. */
export class AgyQuestionWriteInUnsupportedError extends Error {
    constructor(readonly pageIndex: number) {
        super('Antigravity question does not support write-in answers');
        this.name = 'AgyQuestionWriteInUnsupportedError';
    }
}

export class AgyPeerCatalogError extends Error {}

export type AgyPermissionDecision = 'approved' | 'approved_for_session' | 'denied';

export interface AgyProcess {
    readonly sessionId: string | null;
    readonly model: string | null;
    readonly state: AgyTerminalState;
    readonly failure: Error | null;
    readonly revision: number;
    readonly nativeStatus: AgyNativeStatus | null;
    start(options?: { preloadPeerTools?: boolean }): Promise<void>;
    refreshStatus(): Promise<void>;
    confirmIdle(): void;
    setMode(mode: PermissionMode): Promise<void>;
    submit(text: string, steer: boolean, beforeSubmit: () => Promise<void>): Promise<void>;
    compact(): Promise<string>;
    respond(menu: AgyTerminalPermission, decision: AgyPermissionDecision, revalidate: (menu: AgyTerminalPermission) => Promise<boolean>, stepIndex?: number): Promise<(() => Promise<boolean>) | void>;
    answerQuestion(answers: readonly AgyQuestionAnswerPlan[], revalidate: (dialog: AgyTerminalQuestion) => Promise<boolean>): Promise<void>;
    waitForChange(timeoutMs?: number): Promise<void>;
    close(): Promise<void>;
}

export function nativeModeFor(mode: PermissionMode): AgyNativeMode {
    if (mode === 'acceptEdits') throw new Error('Accept Edits requires the Antigravity ACP transport');
    return mode === 'auto' || mode === 'plan' ? mode : 'default';
}

export function agyLaunchArgs(mode: AgyMode, logPath: string, sessionId: string | null, statusPath: string, peerMcpDirectory?: string): string[] {
    if (sessionId && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) {
        throw new Error('Invalid native Antigravity session ID');
    }
    const nativeMode = nativeModeFor(mode.permissionMode);
    return [
        '--settings', JSON.stringify({ agentMode: nativeMode === 'default' ? '' : nativeMode,
            toolPermission: 'request-review', queuedMessages: 'send-immediately', statusLine: agyStatusLine(statusPath) }),
        '--log-file', logPath,
        ...(peerMcpDirectory ? ['--add-dir', peerMcpDirectory] : []),
        ...(sessionId ? [`--conversation=${sessionId}`] : []),
        ...(mode.permissionMode === 'always-proceed' ? ['--dangerously-skip-permissions'] : []),
        ...(mode.model ? ['--model', mode.model] : []),
        ...(mode.effort ? ['--effort', mode.effort] : []),
    ];
}

function envForAgy(): Record<string, string> {
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    env.GEMINI_FORCE_FILE_STORAGE = 'true';
    env.TERM = 'xterm-256color';
    // Keep forwarded credentials available to tools without entering agy's
    // degraded SSH login path.
    for (const key of ['SSH_CLIENT', 'SSH_CONNECTION', 'SSH_TTY']) delete env[key];
    return env;
}

const NON_ONCE_PERMISSION_OPTION = /always|conversation|persist|settings\.json|remote settings|workspace|project|global|pattern|tell\b|what to do|differently|auto mode/i;

function conversationRuleTarget(menu: AgyTerminalPermission, text: string): string | null {
    if (menu.question === MCP_CONFIRMATION_QUESTION) {
        return text === `Yes, and always allow tool '${menu.target}' in this conversation` ? menu.target : null;
    }
    if (menu.question === 'Run this command?') {
        const prefix = /^Yes, and always allow in this conversation for commands that start with '(.+)'$/.exec(text)?.[1];
        if (!prefix || !menu.target.startsWith(prefix)) return null;
        return menu.target === prefix || /^\s/.test(menu.target.slice(prefix.length)) ? prefix : null;
    }
    if (text === `Yes, and always allow '${menu.target}' in this conversation`
        || text === `Yes, and always allow access to '${menu.target}' in this conversation`
        || text === `Yes, and always grant permission for '${menu.target}' in this conversation`
        || text === `Yes, grant permission for ${menu.target} in this conversation`) return menu.target;
    return null;
}

export function conversationPermissionOption(menu: AgyTerminalPermission): { index: number; target: string } | null {
    let match: { index: number; target: string } | null = null;
    for (const option of menu.options) {
        const target = conversationRuleTarget(menu, option.text);
        if (target === null) continue;
        if (match || menu.options.some(other => other !== option && other.index === option.index)) return null;
        match = { index: option.index, target };
    }
    return match;
}

/** Select a unique native label for the requested scope, regardless of its menu position. */
export function permissionOption(menu: AgyTerminalPermission, decision: AgyPermissionDecision): number | null {
    if (decision === 'approved_for_session') return conversationPermissionOption(menu)?.index ?? null;
    const approved = decision === 'approved';
    const choices = menu.options.filter(option => {
        if (menu.question === MCP_CONFIRMATION_QUESTION) {
            return option.text === (approved ? 'Yes, allow tool call' : 'No, deny tool call');
        }
        const prefix = approved ? /^(?:Yes|Allow)\b/ : /^(?:No|Cancel|Deny)\b/;
        return prefix.test(option.text) && !NON_ONCE_PERMISSION_OPTION.test(option.text);
    });
    return choices.length === 1 ? choices[0]!.index : null;
}

// A native MCP denial can race cancellation of its invocation. The step then
// keeps CANCELED but loses its structured decision. Read only a fresh server
// acknowledgement from this process for the exact conversation and step.
async function watchMcpDenial(logPath: string, conversationId: string, stepIndex: number) {
    const before = await stat(logPath);
    const expected = `Tool confirmation for conversation ${conversationId} step ${stepIndex} (type=*gemini_coder_go_proto.Step_Generic approved=false)`;
    return async () => {
        const file = await open(logPath, 'r');
        try {
            const after = await file.stat();
            if (before.dev !== after.dev || before.ino !== after.ino || after.size <= before.size) return false;
            const buffer = Buffer.alloc(Math.min(after.size - before.size, 64 * 1024));
            const { bytesRead } = await file.read(buffer, 0, buffer.length, before.size);
            return buffer.toString('utf8', 0, bytesRead).split('\n').slice(0, -1).some(line =>
                /^I\d{4} \d\d:\d\d:\d\d\.\d+ +\d+ server\.go:\d+\] (.+)$/.exec(line)?.[1] === expected);
        } finally { await file.close(); }
    };
}

/** A single owned native terminal. All application keystrokes are serialized;
 * terminal protocol replies carry no user decisions. */
export class NativeAgyProcess implements AgyProcess {
    private readonly pty = new AgentPtyManager();
    private readonly screen = new AgyTerminalScreen();
    private readonly listeners = new Set<() => void>();
    private directory: string | null = null;
    private closed = false;
    private serial: Promise<unknown> = Promise.resolve();
    private closing: Promise<void> | null = null;
    private statusPath: string | null = null;
    private status: AgyNativeStatus | null = null;
    private readonly recordQuotas = createAgyQuotaRecorder();
    private quotaStatusMtimeMs = 0;
    private pasteState: { busy: boolean; statusMtime: number } | null = null;
    failure: Error | null = null;
    sessionId: string | null;
    model: string | null = null;
    state = readAgyTerminalState(this.screen);

    constructor(private readonly cwd: string, private readonly launchMode: AgyMode, private readonly resumeSessionId: string | null,
        private readonly peerMcpDirectory?: string) {
        this.sessionId = resumeSessionId;
    }

    get revision(): number { return this.screen.revision; }
    get nativeStatus(): AgyNativeStatus | null { return this.status; }

    /** The driver calls this only after a quiet terminal SQLite response. */
    confirmIdle(): void {
        if (!this.closed && !this.failure && this.state.kind === 'prompt' && this.state.editor === ''
            && this.status !== null && isAgyStatusReadyForInput(this.status)) {
            this.state.busy = false;
            this.changed();
        }
    }

    get permissionPending(): boolean {
        return this.sessionId !== null && this.status?.conversationId === this.sessionId && this.status.permissionPending;
    }

    private changed(): void { for (const listener of [...this.listeners]) listener(); }

    private updateEditingBusy(statusMtime = this.quotaStatusMtimeMs): void {
        if (this.state.kind !== 'prompt' || !this.state.editing) return;
        // Hidden footer hints are ambiguous only during the current paste.
        // A fresh idle hook can end a turn while guidance is being pasted;
        // an old busy paint must not stick after that paste has finished.
        const paste = this.pasteState;
        if (paste && statusMtime === paste.statusMtime) this.state.busy = paste.busy;
        else this.state.busy = this.status !== null && !isAgyStatusReadyForInput(this.status);
    }

    private check(): void {
        if (this.closed) throw new Error('Antigravity process stopped');
        if (this.failure) throw this.failure;
    }

    private write(keys: string): void {
        this.check();
        if (!this.pty.isRunning) throw new Error('Antigravity terminal is not running');
        this.pty.write(keys);
    }

    waitForChange(timeoutMs = 75): Promise<void> {
        if (this.closed || this.failure) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => { clearTimeout(timer); this.listeners.delete(done); resolve(); };
            const timer = setTimeout(done, timeoutMs);
            this.listeners.add(done);
        });
    }

    private async until(check: () => boolean, timeoutMs: number, error: string): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (true) {
            this.check();
            if (check()) return;
            if (Date.now() >= deadline) throw new Error(error);
            await this.waitForChange(Math.min(75, deadline - Date.now()));
        }
    }

    private exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.serial.then(() => { this.check(); return operation(); });
        this.serial = result.catch(() => {});
        return result;
    }

    async refreshStatus(): Promise<void> {
        if (!this.statusPath || this.closed) return;
        let text: string;
        let modifiedAt: number;
        try {
            // The hook atomically replaces the file. Read data and its time
            // from the same inode; re-reading a stale hook must not renew quotas.
            const file = await open(this.statusPath, 'r');
            try { text = await file.readFile('utf8'); modifiedAt = (await file.stat()).mtimeMs; }
            finally { await file.close(); }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        const status = parseAgyNativeStatus(text);
        if (!status) return;
        if (status.conversationId && this.sessionId && status.conversationId !== this.sessionId) {
            throw new Error('Antigravity switched to a different native conversation');
        }
        this.status = status;
        this.sessionId ??= status.conversationId;
        this.model = status.model ? `${status.model}${status.effort && !status.model.toLowerCase().includes(status.effort) ? ` · ${status.effort}` : ''}` : this.model;
        if (modifiedAt !== this.quotaStatusMtimeMs) {
            this.recordQuotas(status.quotas, modifiedAt);
            this.quotaStatusMtimeMs = modifiedAt;
        }
        this.updateEditingBusy(modifiedAt);
    }

    async start(options: { preloadPeerTools?: boolean } = {}): Promise<void> {
        // runAgy already populated this process's catalog during normalization;
        // reuse it to distinguish the startup placeholder model from selection.
        const catalog = this.launchMode.model ? listAgyModels() : Promise.resolve(null);
        void catalog.catch(() => {});
        this.directory = await mkdtemp(join(tmpdir(), 'hapi-agy-'));
        if (this.closed) await rm(this.directory, { recursive: true, force: true });
        this.check();
        const logPath = join(this.directory, 'native.log');
        this.statusPath = join(this.directory, 'status.json');
        const args = agyLaunchArgs(this.launchMode, logPath, this.sessionId, this.statusPath, this.peerMcpDirectory);
        this.pty.spawn({ command: getAgentLaunchCommand('agy'), args, cwd: this.cwd, env: envForAgy(), cols: this.screen.cols, rows: this.screen.rows,
            onData: data => {
                if (this.closed) return;
                this.screen.write(data);
                this.state = readAgyTerminalState(this.screen);
                this.updateEditingBusy();
                for (const reply of this.screen.takeResponses()) this.pty.write(reply);
                this.changed();
            },
            onError: error => { this.failure = error; this.changed(); },
            onExit: code => {
                if (!this.closed) this.failure = new Error(`Antigravity exited (${code ?? 'signal'})`);
                this.changed();
            },
        });
        const expectedModels = expectedAgyModelNames(this.launchMode, (await catalog)?.availableModels ?? []);
        const deadline = Date.now() + 120_000;
        let trusted = false;
        let bypassConfirmed = this.launchMode.permissionMode !== 'always-proceed';
        while (Date.now() < deadline) {
            this.check();
            await this.refreshStatus();
            if (this.state.kind === 'trust' && !trusted) {
                // The user chose this working directory for the coding session.
                // Only the exact native project-trust menu can take this key.
                trusted = true;
                this.write('\r');
            }
            if (!bypassConfirmed) {
                try {
                    const log = await readFile(logPath, 'utf8');
                    this.sessionId ??= log.match(/Created conversation ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/i)?.[1] ?? null;
                    bypassConfirmed ||= log.includes('--dangerously-skip-permissions: auto-approving all tool permissions');
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                }
            }
            if (this.state.kind === 'prompt' && !this.state.busy && this.status && isAgyStatusReadyForInput(this.status)
                && (!this.resumeSessionId || this.status.conversationId === this.resumeSessionId)
                && this.status.mode === nativeModeFor(this.launchMode.permissionMode)
                && matchesAgyStatusModel(this.status, expectedModels)
                && (!this.launchMode.effort || this.status.effort === this.launchMode.effort) && bypassConfirmed) {
                // A fresh native session creates its UUID only on first send.
                // Prewarming must not wait for a conversation that does not exist.
                await this.setMode(this.launchMode.permissionMode);
                const footerModel = this.state.footer?.split(/\s{2,}/).at(-1)?.replace(/^(?:accept-edits|auto|plan)\s*·\s*/, '').trim();
                this.model ||= footerModel || this.launchMode.model || null;
                if (this.peerMcpDirectory && options.preloadPeerTools !== false) {
                    await this.exclusive(() => this.preloadPeerTools());
                }
                return;
            }
            if (this.state.kind === 'login' && this.state.lines.some(line => /Select login method/.test(line))) {
                throw new Error('Antigravity authentication required. Run agy in a terminal to sign in, then resume this session.');
            }
            await this.waitForChange(250);
        }
        throw new Error('Antigravity did not reach its native input prompt. Check agy 1.5.2 or newer and its terminal login.');
    }

    /** The first model request snapshots ready MCP servers. Open the local catalog
     * before accepting user input, including when resuming a native conversation. */
    private async preloadPeerTools(): Promise<void> {
        const idle = () => this.state.kind === 'prompt' && !this.state.busy && this.state.editor === '';
        const selected = () => {
            if (this.state.kind !== 'command' || this.state.editor !== '/mcp') return false;
            const editor = this.state.lines.lastIndexOf('> /mcp');
            return editor >= 0 && this.state.lines.slice(editor + 1).some(line => /^\s*>\s+\/mcp\s+\S/.test(line));
        };
        const ready = () => showsReadyPeerCatalog(this.screen.logicalLines());
        try {
            if (!idle()) throw new Error('Native input is busy');
            this.write('\x1b[200~/mcp\x1b[201~');
            await this.until(selected, 3_000, 'Native /mcp command is unavailable');
            if (!selected()) throw new Error('Native command selection changed');
            this.write('\r');
            await this.until(ready, 8_000, 'Native MCP panel did not confirm the four HAPI peer tools');
            if (!ready()) throw new Error('Native MCP panel changed');
            const revision = this.revision;
            this.write('\x1b');
            await this.until(() => this.revision > revision && idle() && !ready(), 3_000, 'Native MCP panel did not close');
        } catch (error) {
            this.check();
            throw new AgyPeerCatalogError(error instanceof Error ? error.message : String(error));
        }
    }

    setMode(mode: PermissionMode): Promise<void> {
        if ((mode === 'always-proceed') !== (this.launchMode.permissionMode === 'always-proceed')) {
            return Promise.reject(new Error('Always Proceed requires restarting the native Antigravity process'));
        }
        return this.exclusive(async () => {
            const expected = nativeModeFor(mode);
            const visited = new Set<AgyNativeMode>();
            while (true) {
                const state = this.state;
                if (state.kind !== 'prompt' || state.busy || state.editor !== '' || state.mode === null) {
                    throw new Error('Antigravity is not at an empty input prompt for mode selection');
                }
                if (state.mode === expected) return;
                if (visited.has(state.mode)) throw new Error(`Antigravity native ${mode} mode is unavailable for this account`);
                visited.add(state.mode);
                const before = state.mode;
                this.write('\x1b[Z'); // Native Shift+Tab; available modes can vary.
                await this.until(() => this.state.kind === 'prompt' && this.state.mode !== before, 3_000,
                    'Antigravity did not confirm the requested mode change');
            }
        });
    }

    submit(text: string, steer: boolean, beforeSubmit: () => Promise<void>): Promise<void> {
        return this.exclusive(() => this.pasteAndSubmit(text, steer, beforeSubmit));
    }

    private async pasteAndSubmit(text: string, steer: boolean, beforeSubmit: () => Promise<void>, command = false): Promise<void> {
        const input = normalizeAgyInput(text);
        const ready = () => this.state.kind === 'prompt' && this.state.busy === steer && this.state.editor === '';
        if (!ready()) throw new Error(steer ? 'Antigravity cannot accept guidance while another native dialog owns input' : 'Antigravity input is not ready');
        // Capture the durable receipt baseline under the same input lock.
        await beforeSubmit();
        if (!ready()) throw new Error('Antigravity input changed before submission');
        const before = this.revision;
        let entered = false;
        this.pasteState = { busy: steer, statusMtime: this.quotaStatusMtimeMs };
        try {
            this.write(`\x1b[200~${input}\x1b[201~`);
            await this.until(() => this.revision > before && (this.state.kind === 'prompt' || command && this.state.kind === 'command')
                && this.state.editor !== null && this.state.editor !== '', 5_000,
            'Antigravity did not accept the pasted message');
            if (!(this.state.kind === 'prompt' || command && this.state.kind === 'command') || this.state.busy !== steer
                || command && this.state.editor !== input) throw new Error('Antigravity input changed while pasting');
            // Enter is deliberately a separate write after the editor paint.
            // That paint confirms the paste, not durable message delivery.
            entered = true;
            this.write('\r');
        } catch (error) {
            if (!entered && !this.failure && this.state.kind === 'prompt') {
                // A turn can finish between paste and Enter. Clear only a
                // confirmed prompt editor, and confirm the clear before reuse.
                // If native cannot clear it, retirement remains the safe path.
                let cleared = false;
                try {
                    if (this.state.editor !== '') {
                        const revision = this.revision;
                        this.write('\x15'); // Native Ctrl+U: clear input, never submit.
                        await this.until(() => this.revision > revision && this.state.kind === 'prompt' && this.state.editor === '',
                            1_000, 'Antigravity did not clear the unsubmitted message');
                    }
                    cleared = this.state.kind === 'prompt' && this.state.editor === '';
                } catch (clearError) {
                    logger.debug('[agy] Unsubmitted input clear failed', { error: String(clearError) });
                }
                if (cleared) {
                    logger.debug('[agy] PTY input rejected', { event: 'paste-rejected-before-enter', steer, cleared: true });
                    throw error;
                }
            }
            // Enter may have reached native: never replay it automatically.
            this.failure = entered ? new AgyIndeterminateDeliveryError(String(error)) : error instanceof Error ? error : new Error(String(error));
            this.changed();
            throw this.failure;
        } finally {
            this.pasteState = null;
            this.updateEditingBusy();
        }
    }

    compact(): Promise<string> {
        return this.exclusive(async () => {
            if (this.state.kind !== 'prompt' || this.state.busy || this.state.editor !== '') throw new Error('Antigravity must be idle before compacting');
            // A prewarmed terminal has no native conversation until its first
            // prompt. Its dynamic /compact command may not be registered yet.
            // A zero usage snapshot alone cannot make this decision: it can
            // trail a real completed turn while the status hook catches up.
            if (!this.sessionId) return 'Nothing to compact yet.';
            const previous = readCompactResult(this.state);
            await this.pasteAndSubmit('/compact', false, async () => {}, true);
            const enteredAt = Date.now();
            let sawBusy = false;
            let idleSince: number | null = null;
            while (Date.now() - enteredAt < 180_000) {
                this.check();
                const state = this.state;
                if (state.lines.some((line, index) => /^> Unknown command: \/compact\s*$/.test(line)
                    && /^─{10,}\s*$/.test(state.lines[index - 1] ?? '') && /^─{10,}\s*$/.test(state.lines[index + 1] ?? ''))) {
                    this.failure = new Error('Antigravity does not expose /compact for this conversation.');
                    throw this.failure;
                }
                sawBusy ||= state.kind === 'prompt' && state.busy && state.lines.some(line => /Compacting conversation[….]/.test(line));
                const result = readCompactResult(state);
                const idle = state.kind === 'prompt' && !state.busy && state.editor === '';
                if (result && (sawBusy || result !== previous || result === 'Nothing to compact yet.') && idle) return result;
                if (sawBusy && idle) {
                    idleSince ??= Date.now();
                    if (Date.now() - idleSince >= 750) throw new Error('Antigravity stopped compacting without reporting a completion result. Check /context before retrying.');
                } else idleSince = null;
                if (state.kind === 'permission' || state.kind === 'question' || state.kind === 'login' || state.kind === 'trust') {
                    this.failure = new Error('Antigravity compaction requires an unexpected native interaction');
                    throw this.failure;
                }
                await this.waitForChange();
            }
            this.failure = new Error('Antigravity did not confirm compaction within 3 minutes');
            throw this.failure;
        });
    }

    respond(menu: AgyTerminalPermission, decision: AgyPermissionDecision, revalidate: (menu: AgyTerminalPermission) => Promise<boolean>, stepIndex?: number) {
        return this.exclusive(async () => {
            const option = permissionOption(menu, decision);
            if (option === null) throw new Error('Antigravity has no matching approval choice for this request');
            const liveMenu = () => this.state.kind === 'permission' && this.state.permission?.identity === menu.identity
                ? this.state.permission
                : null;
            const confirm = async (timeoutMs: number) => {
                const deadline = Date.now() + timeoutMs;
                while (true) {
                    this.check();
                    await this.refreshStatus();
                    const active = liveMenu();
                    if (!active || !await revalidate(active) || !liveMenu()) throw new Error('Antigravity approval is no longer active');
                    if (this.permissionPending) return;
                    if (Date.now() >= deadline) throw new Error('Antigravity did not confirm an active native approval');
                    await this.waitForChange(Math.min(75, deadline - Date.now()));
                }
            };
            // Native status updates can trail the menu by about 300 ms. Require
            // its structured pending flag as well as the live menu and DB row;
            // assistant output or a stale screen alone cannot authorize keys.
            await confirm(2_000);
            for (let count = 0; this.state.permission?.selected !== option; count++) {
                if (count >= menu.options.length || !liveMenu()) throw new Error('Antigravity approval menu changed');
                const selected = this.state.permission!.selected;
                this.write(option < selected ? '\x1b[A' : '\x1b[B');
                await this.until(() => !liveMenu() || this.state.permission?.selected !== selected, 2_000,
                    'Antigravity did not confirm the approval selection');
            }
            const checkDenial = decision === 'denied' && menu.question === MCP_CONFIRMATION_QUESTION && this.directory && this.sessionId && stepIndex !== undefined
                ? await watchMcpDenial(join(this.directory, 'native.log'), this.sessionId, stepIndex).catch(() => undefined)
                : undefined;
            await confirm(0);
            if (this.state.permission?.selected !== option) throw new Error('Antigravity approval menu changed');
            this.write('\r');
            return checkDenial;
        });
    }

    answerQuestion(answers: readonly AgyQuestionAnswerPlan[], revalidate: (dialog: AgyTerminalQuestion) => Promise<boolean>): Promise<void> {
        return this.exclusive(async () => {
            if (answers.length === 0) throw new Error('Antigravity question answer cannot be empty');
            const matchesExpectedLabels = (dialog: AgyTerminalQuestion, expectedOptions: readonly string[] | undefined): boolean => {
                if (!expectedOptions) return true;
                const liveOptions = dialog.options.filter(opt => !opt.writeIn);
                return liveOptions.length === expectedOptions.length
                    && liveOptions.every((opt, idx) => {
                        const segments = opt.segments?.length ? opt.segments : [opt.text.trim()];
                        return opt.index === idx + 1 && matchesWrappedSegments(expectedOptions[idx]!.trim(), segments);
                    });
            };
            const assertActive = async (
                expectedPage: number,
                checks: {
                    expectedIdentity?: string;
                    expectedSelected?: number;
                    disallowSelected?: number;
                    writingIn?: boolean;
                    expectedCheckedRows?: ReadonlySet<number>;
                } = {}
            ) => {
                this.check();
                const expectedOptions = answers[expectedPage - 1]?.expectedOptions;
                const matchesChecked = (dialog: AgyTerminalQuestion): boolean => {
                    if (!checks.expectedCheckedRows) return true;
                    return dialog.options
                        .filter(opt => !opt.writeIn)
                        .every(opt => Boolean(opt.checked) === checks.expectedCheckedRows!.has(opt.index));
                };
                const matchesState = (dialog: AgyTerminalQuestion | undefined, identity?: string): dialog is AgyTerminalQuestion =>
                    this.state.kind === 'question'
                    && Boolean(dialog)
                    && dialog!.total === answers.length
                    && dialog!.index === expectedPage
                    && (identity === undefined || dialog!.identity === identity)
                    && (checks.expectedSelected === undefined || dialog!.selected === checks.expectedSelected)
                    && (checks.disallowSelected === undefined || dialog!.selected !== checks.disallowSelected)
                    && (checks.writingIn === undefined || dialog!.writingIn === checks.writingIn)
                    && matchesExpectedLabels(dialog!, expectedOptions)
                    && matchesChecked(dialog!);
                const liveDialog = this.state.question;
                if (!matchesState(liveDialog, checks.expectedIdentity)
                    || !await revalidate(liveDialog)
                    || !matchesState(this.state.question, liveDialog.identity)) {
                    throw new Error('Antigravity question is no longer active');
                }
            };
            const moveTo = async (expectedPage: number, expectedIdentity: string, targetRow: number) => {
                for (let step = 0; this.state.question?.selected !== targetRow; step++) {
                    const current = this.state.question;
                    if (this.state.kind !== 'question' || !current || current.index !== expectedPage
                        || current.identity !== expectedIdentity || step >= current.options.length + 2) {
                        throw new Error('Antigravity question menu changed');
                    }
                    const selected = current.selected;
                    this.write(targetRow < selected ? '\x1b[A' : '\x1b[B');
                    // Wait for the updated question frame rather than resolving on a
                    // transient partial-redraw 'other' frame between VT chunks.
                    await this.until(
                        () => this.state.kind === 'prompt'
                            || (this.state.kind === 'question'
                                && (this.state.question?.index !== expectedPage
                                    || this.state.question?.identity !== expectedIdentity
                                    || this.state.question?.selected !== selected)),
                        2_000,
                        'Antigravity did not confirm question navigation'
                    );
                }
            };
            const waitAdvance = async (expectedPage: number, isLast: boolean) => {
                await this.until(
                    () => isLast
                        ? this.state.kind !== 'question'
                        : this.state.kind === 'prompt' || (this.state.kind === 'question' && this.state.question?.index === expectedPage + 1),
                    3_000,
                    isLast ? 'Antigravity did not accept the question submission' : 'Antigravity did not advance to the next question'
                );
            };

            const currentPage = this.state.kind === 'question'
                && this.state.question
                && this.state.question.total === answers.length
                && this.state.question.index >= 1
                && this.state.question.index <= answers.length
                ? this.state.question.index
                : 1;

            // A recoverable failure re-offers the entire form. Native retains
            // answers on earlier pages, so revisit them to replace revised
            // answers or clear them when the user skips the form.
            for (let page = currentPage; page > 1; page--) {
                await assertActive(page, { writingIn: false });
                this.write('\x1b[D'); // Native Left / Back, outside the write-in editor.
                await this.until(
                    () => this.state.kind === 'prompt'
                        || (this.state.kind === 'question' && this.state.question?.index === page - 1),
                    3_000,
                    'Antigravity did not return to the previous question'
                );
            }

            for (let qIndex = 0; qIndex < answers.length; qIndex++) {
                const page = qIndex + 1;
                const isLast = qIndex === answers.length - 1;
                await this.until(
                    () => this.state.kind === 'question' && this.state.question?.index === page,
                    3_000,
                    'Antigravity did not show the expected question'
                );
                await assertActive(page);
                const qState = this.state.question!;
                const pageIdentity = qState.identity;
                const plan = answers[qIndex]!;
                const writeInOption = qState.options.find(opt => opt.writeIn);
                const writeInRow = writeInOption?.index;
                const optionRows = [...new Set(plan.optionIndices)]
                    .filter(idx => Number.isInteger(idx) && idx >= 0)
                    .sort((a, b) => a - b)
                    .map(idx => idx + 1)
                    .filter(row => qState.options.some(opt => opt.index === row && !opt.writeIn));
                const rawWriteIn = plan.writeIn?.replace(/\r\n?|\n/g, ' ').trim() ?? '';
                const writeIn = rawWriteIn ? normalizeAgyInput(rawWriteIn) : '';

                if (plan.skip) {
                    await assertActive(page, { expectedIdentity: pageIdentity });
                    this.write('\x1b');
                    await waitAdvance(page, isLast);
                    continue;
                }
                if (writeIn && writeInRow === undefined) {
                    throw new AgyQuestionWriteInUnsupportedError(qIndex);
                }
                if (optionRows.length === 0 && !writeIn) {
                    throw new Error('Antigravity question answer did not match any available option');
                }

                const submitWriteIn = async (expectedCheckedRows?: ReadonlySet<number>) => {
                    if (writeInRow === undefined) {
                        throw new AgyQuestionWriteInUnsupportedError(qIndex);
                    }
                    await moveTo(page, pageIdentity, writeInRow);
                    await assertActive(page, {
                        expectedIdentity: pageIdentity,
                        expectedSelected: writeInRow,
                        writingIn: false,
                        ...(expectedCheckedRows ? { expectedCheckedRows } : {}),
                    });
                    this.write('\r');
                    await this.until(
                        () => this.state.kind === 'question' && this.state.question?.index === page
                            && this.state.question.identity === pageIdentity && this.state.question.writingIn,
                        2_000,
                        'Antigravity did not open write-in input'
                    );
                    await assertActive(page, {
                        expectedIdentity: pageIdentity,
                        writingIn: true,
                        ...(expectedCheckedRows ? { expectedCheckedRows } : {}),
                    });
                    const before = this.revision;
                    const beforeText = this.state.question?.writeInText ?? '';
                    this.write(`\x1b[200~${writeIn}\x1b[201~`);
                    await this.until(
                        () => this.revision > before && this.state.kind === 'question' && this.state.question?.index === page
                            && this.state.question.identity === pageIdentity
                            && this.state.question.writingIn
                            && this.state.question.writeInText.trim().length > 0
                            && (this.state.question.writeInText !== beforeText || beforeText === writeIn),
                        5_000,
                        'Antigravity did not accept the write-in answer'
                    );
                    await assertActive(page, {
                        expectedIdentity: pageIdentity,
                        writingIn: true,
                        ...(expectedCheckedRows ? { expectedCheckedRows } : {}),
                    });
                    this.write('\r');
                    await waitAdvance(page, isLast);
                };

                if (qState.multiSelect) {
                    const desiredRows = new Set(optionRows);
                    const selectableRows = qState.options
                        .filter(opt => !opt.writeIn)
                        .map(opt => opt.index);
                    for (const row of selectableRows) {
                        const shouldBeChecked = desiredRows.has(row);
                        const currentOption = this.state.question?.options.find(opt => opt.index === row);
                        if (Boolean(currentOption?.checked) === shouldBeChecked) continue;
                        await moveTo(page, pageIdentity, row);
                        const liveOption = this.state.question?.options.find(opt => opt.index === row);
                        if (Boolean(liveOption?.checked) === shouldBeChecked) continue;
                        await assertActive(page, { expectedIdentity: pageIdentity, expectedSelected: row });
                        this.write(' ');
                        await this.until(
                            () => this.state.kind === 'prompt'
                                || (this.state.kind === 'question'
                                    && (this.state.question?.index !== page
                                        || this.state.question?.identity !== pageIdentity
                                        || Boolean(this.state.question?.options.find(opt => opt.index === row)?.checked) === shouldBeChecked)),
                            2_000,
                            'Antigravity did not confirm checkbox toggle'
                        );
                    }
                    if (writeIn) {
                        await submitWriteIn(desiredRows);
                    } else {
                        if (writeInRow !== undefined && this.state.question?.selected === writeInRow && qState.options.some(opt => !opt.writeIn)) {
                            await moveTo(page, pageIdentity, qState.options.find(opt => !opt.writeIn)!.index);
                        }
                        await assertActive(page, {
                            expectedIdentity: pageIdentity,
                            ...(writeInRow !== undefined ? { disallowSelected: writeInRow } : {}),
                            expectedCheckedRows: desiredRows,
                        });
                        this.write('\r');
                        await waitAdvance(page, isLast);
                    }
                } else if (writeIn && optionRows.length === 0) {
                    await submitWriteIn();
                } else {
                    await moveTo(page, pageIdentity, optionRows[0]!);
                    await assertActive(page, { expectedIdentity: pageIdentity, expectedSelected: optionRows[0]! });
                    this.write('\r');
                    await waitAdvance(page, isLast);
                }
            }
        });
    }

    close(): Promise<void> {
        this.closed = true;
        this.changed();
        this.closing ??= (async () => {
            const pid = this.pty.pid;
            try {
                if (pid && this.pty.isRunning && !await killProcessTreeByPid(pid)) {
                    const error = new Error('Could not confirm that every Antigravity tool subprocess stopped');
                    logger.warn('[agy]', error.message);
                    throw error;
                }
            } finally {
                this.pty.kill();
                if (this.directory) await rm(this.directory, { recursive: true, force: true });
            }
        })();
        return this.closing;
    }
}

function readCompactResult(state: AgyTerminalState): string | null {
    const lines = state.lines;
    const footer = state.footer ? lines.lastIndexOf(state.footer) : -1;
    if (state.kind === 'prompt' && state.editor === '' && footer >= 2
        && /^> Nothing to compact yet\.\s*$/.test(lines[footer - 2]!)) return 'Nothing to compact yet.';
    let start = lines.length - 1;
    while (start >= 0 && !/^> \/compact\s*$/.test(lines[start]!)) start--;
    if (start < 0) return null;
    const result = lines.slice(start + 1);
    const completed = result.findIndex(line => /^─+ Conversation compacted ─+\s*$/.test(line));
    if (completed >= 0) return ['Conversation compacted.', result[completed + 1]?.trim()].filter(Boolean).join('\n\n');
    return null;
}

export function createAgyProcess(path: string, mode: AgyMode, sessionId: string | null, peerMcpDirectory?: string): AgyProcess {
    return new NativeAgyProcess(path, mode, sessionId, peerMcpDirectory);
}
