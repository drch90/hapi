import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isObject } from '@hapi/protocol';
import type { PermissionMode } from '@hapi/protocol/types';
import type { PermissionRequest } from '@/agent/types';
import type { HapiMcpToolName } from '@/claude/utils/startHappyServer';
import type { AutoApprovalDecision } from '@/modules/common/permission/BasePermissionHandler';
import { hashObject } from '@/utils/deterministicJson';
import { AGY_SAFE_HAPI_MCP_TOOLS } from './utils/systemPrompt';

function hasText(value: unknown): value is string {
    return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

type McpTarget = ['mcp', string, string] | ['mcp-native', string];

/** A secondary resource check or an enforced review always needs a fresh decision. */
export function needsFreshAgyApproval(request: PermissionRequest): boolean {
    if (request.additionalPermission) return true;
    const meta = request.nativeMeta;
    if (!isObject(meta) || !isObject(meta.antigravity)) return false;
    const review = meta.antigravity.autoReview;
    if (!isObject(review) || !isObject(review.trigger)) return false;
    const trigger = review.trigger.type;
    return trigger === 'force_ask_hook' || trigger === 'secure_mode' || trigger === 'cross_project_isolation';
}

/** agy can announce the same tool directly or through call_mcp_tool. */
function mcpTarget(
    request: PermissionRequest,
    name: string | undefined,
    hapiTools: readonly HapiMcpToolName[]
): McpTarget | null {
    // agy 1.6.3 classifies call_mcp_tool as execute too. Only the native
    // wrapper may identify an MCP server/tool on an execution request.
    if (request.kind === 'execute' && name !== 'call_mcp_tool') return null;
    const direct = name && name !== 'call_mcp_tool' ? name : null;
    if (direct && !direct.startsWith('mcp_')) return null;

    let target: McpTarget | null = null;
    for (const input of [request.nativeArgs, request.rawInput]) {
        if (!isObject(input)) continue;
        if ('CommandLine' in input) return null;
        if (!('ServerName' in input || 'ToolName' in input)) continue;
        const { ServerName: server, ToolName: tool } = input;
        if (!hasText(server) || !hasText(tool)) return null;
        if (target && (target[1] !== server || target[2] !== tool)) return null;
        if (direct) {
            const exactDouble = direct === `mcp__${server}__${tool}`;
            const unambiguousSingle = direct === `mcp_${server}_${tool}`
                && ((server === 'hapi' && hapiTools.some((enabled) => enabled === tool))
                    || (!server.includes('_') && !tool.includes('_')));
            if (!exactDouble && !unambiguousSingle) return null;
        }
        if (server === 'hapi' && !hapiTools.some((enabled) => enabled === tool)) return null;
        target = ['mcp', server, tool];
    }
    if (target || !direct) return target;
    if (direct.startsWith('mcp_hapi_') || direct.startsWith('mcp__hapi__')) {
        const tool = hapiTools.find((tool) => direct === `mcp_hapi_${tool}` || direct === `mcp__hapi__${tool}`);
        return tool ? ['mcp', 'hapi', tool] : null;
    }
    // Server and tool names may themselves contain underscores. Keep an
    // ambiguous native id intact instead of guessing a server boundary.
    const parts = direct.startsWith('mcp__') ? direct.slice(5).split('__') : direct.slice(4).split('_');
    if (parts.length < 2 || !parts.every(hasText)) return null;
    return parts.length === 2 ? ['mcp', parts[0], parts[1]] : ['mcp-native', direct];
}

/** Only the explicitly enabled self-session tools are pre-approved. */
export function resolveAgyHapiMcpAutoApproval(
    request: PermissionRequest,
    _mode: PermissionMode | undefined,
    announcedName?: string
): AutoApprovalDecision | null {
    if (request.nativeName && announcedName && request.nativeName !== announcedName) return null;
    const title = request.title?.trim().toLowerCase();
    const name = request.nativeName ?? announcedName ?? (title?.startsWith('mcp__hapi__') ? title : undefined);
    const target = mcpTarget(request, name, AGY_SAFE_HAPI_MCP_TOOLS);
    return target?.[0] === 'mcp' && target[1] === 'hapi' ? 'approved' : null;
}

/** Bind both the requested path and its destination so repointing a symlink
 * (including a parent directory symlink or dangling symlink) cannot turn a
 * grant for one file or working directory into another. */
function pathTarget(base: string, target: string): string | null {
    const absolute = resolve(base, target);
    try {
        return realpathSync.native(absolute);
    } catch (error) {
        if (!isObject(error) || error.code !== 'ENOENT') return null;
    }

    const tail: string[] = [];
    let current = absolute;
    while (true) {
        try {
            lstatSync(current);
            // Entry exists on disk while realpath failed with ENOENT: dangling symlink.
            return null;
        } catch (error) {
            if (!isObject(error) || error.code !== 'ENOENT') return null;
        }
        const parent = dirname(current);
        if (parent === current) return join(current, ...tail);
        tail.unshift(basename(current));
        current = parent;
        try {
            return join(realpathSync.native(current), ...tail);
        } catch (error) {
            if (!isObject(error) || error.code !== 'ENOENT') return null;
        }
    }
}

function operationKey(name: string, input: Record<string, unknown>, cwd: string): string | null {
    const { toolSummary, Cwd = cwd, ...args } = input;
    if (!hasText(Cwd)) return null;
    switch (name) {
        case 'run_command': {
            if (!hasText(args.CommandLine)) return null;
            // Waiting for a different length of time doesn't change the
            // command. Keep the exact command, working directory and flags.
            const { WaitMsBeforeAsync, ...execution } = args;
            const directory = pathTarget(cwd, Cwd);
            return directory ? hashObject([name, Cwd, directory, execution]) : null;
        }
        case 'read_file':
        case 'edit_file':
        case 'write_file': {
            if (!hasText(args.Path) || 'ArtifactMetadata' in args) return null;
            const directory = resolve(cwd, Cwd);
            const file = pathTarget(directory, args.Path);
            return file ? hashObject([name, Cwd, args.Path, file]) : null;
        }
        case 'search_web':
            if (!hasText(args.query)) return null;
            return hashObject([name, args]);
        case 'ask_permission': {
            if (!hasText(args.action) || !hasText(args.target) || args.action === 'custom') return null;
            if (args.action === 'read_file' || args.action === 'write_file' || args.action === 'edit_file') {
                const file = pathTarget(resolve(cwd, Cwd), args.target);
                return file ? hashObject([name, Cwd, args.action, args.target, file]) : null;
            }
            return hashObject([name, Cwd, args.action, args.target]);
        }
        default:
            return null;
    }
}

/** Only an explicit user approval can populate the conversation's grants.
 * Display titles and tool call ids never identify an authorized operation. */
export function agySessionApprovalKey(
    request: PermissionRequest,
    hapiTools: readonly HapiMcpToolName[],
    cwd: string,
    announcedName?: string
): string | null {
    if (request.nativeName && announcedName && request.nativeName !== announcedName) return null;
    const name = request.nativeName ?? announcedName;
    const inputs = [request.nativeArgs, request.rawInput];
    if (name === 'call_mcp_tool' || name?.startsWith('mcp_') ||
        inputs.some((input) => isObject(input) && ('ServerName' in input || 'ToolName' in input))) {
        const target = mcpTarget(request, name, hapiTools);
        return target ? JSON.stringify(target) : null;
    }

    // Older ACP requests can omit the native name on a structured shell call.
    const operation = name ?? (request.kind === 'execute' ? 'run_command' : null);
    if (!operation || (request.kind === 'execute' && operation !== 'run_command' && operation !== 'ask_permission')) return null;
    let key: string | null = null;
    for (const input of inputs) {
        if (input == null) continue;
        if (!isObject(input) || Array.isArray(input)) return null;
        if (Object.keys(input).length === 0) continue;
        if ('CommandLine' in input && operation !== 'run_command') return null;
        const next = operationKey(operation, input, cwd);
        if (!next || (key && key !== next)) return null;
        key = next;
    }
    return key;
}
