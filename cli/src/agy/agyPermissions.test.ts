import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PermissionRequest } from '@/agent/types';
import { agySessionApprovalKey } from './agyPermissions';
import { getAgyHapiMcpTools } from './utils/systemPrompt';

function key(nativeName: string, rawInput: unknown, extra: Partial<PermissionRequest> = {}) {
    return agySessionApprovalKey({
        id: 'req', toolCallId: 'call', sessionId: 'conv', nativeName, rawInput, options: [], ...extra
    }, getAgyHapiMcpTools({}), '/work');
}

describe('Antigravity session approvals', () => {
    it('binds the exact command and execution options, ignoring only display and waiting fields', () => {
        const input = { CommandLine: 'echo "a  b"' };
        const granted = key('run_command', input);
        expect(granted).toBeTruthy();
        expect(key('run_command', { ...input, Cwd: '/work', toolSummary: 'new', WaitMsBeforeAsync: 1 })).toBe(granted);
        for (const change of [
            { CommandLine: 'echo "a b"' }, { CommandLine: 'echo "a  b"\nls' },
            { Cwd: '/other' }, { IsDaemon: true }, { Env: { A: '1' } }
        ]) {
            expect(key('run_command', { ...input, ...change })).not.toBe(granted);
        }
        expect(key('run_command', input, { nativeArgs: { CommandLine: 'another' } })).toBeNull();
        expect(key('run_command', { CommandLine: ' ' })).toBeNull();
    });

    it('separates file actions and keeps plan artifacts and missing paths out of remembered edits', () => {
        const input = { Path: '/work/note' };
        const grants = ['read_file', 'write_file', 'edit_file'].map((name) => key(name, input));
        expect(grants.every(Boolean)).toBe(true);
        expect(new Set(grants).size).toBe(3);
        expect(key('write_file', { ...input, ArtifactMetadata: { Summary: 'Review' } })).toBeNull();
        expect(key('read_file', input, { nativeArgs: { Path: '/other' } })).toBeNull();
        expect(key('edit_file', { Path: '' })).toBeNull();
        expect(key('edit_file', { ...input, CommandLine: 'ls' })).toBeNull();
    });

    it.skipIf(process.platform === 'win32')('rechecks a file path or cwd when symlinks change or dangle', () => {
        const root = mkdtempSync(join(tmpdir(), 'agy-grants-'));
        try {
            const Path = join(root, 'note');
            const initial = key('write_file', { Path });
            writeFileSync(Path, 'a');
            expect(key('write_file', { Path, Content: 'b' })).toBe(initial);
            renameSync(Path, join(root, 'other'));
            symlinkSync('other', Path);
            expect(key('write_file', { Path })).not.toBe(initial);

            // A dangling symlink must never reuse a grant made before creation.
            unlinkSync(Path);
            symlinkSync(join(root, 'missing-target'), Path);
            expect(key('write_file', { Path })).toBeNull();
            expect(key('ask_permission', { action: 'write_file', target: Path })).toBeNull();

            // Repointing a parent directory symlink invalidates grants for both
            // non-existent files and run_command working directories.
            const dirA = join(root, 'dir-a');
            const dirB = join(root, 'dir-b');
            const link = join(root, 'link');
            mkdirSync(dirA);
            mkdirSync(dirB);
            symlinkSync(dirA, link);
            const nestedPath = join(link, 'future.txt');
            const nestedInitial = key('write_file', { Path: nestedPath });
            const cmdInitial = key('run_command', { CommandLine: 'ls', Cwd: link });
            expect(nestedInitial).toBeTruthy();
            expect(cmdInitial).toBeTruthy();
            writeFileSync(join(dirA, 'future.txt'), 'ok');
            expect(key('write_file', { Path: nestedPath, Content: 'v2' })).toBe(nestedInitial);

            unlinkSync(link);
            symlinkSync(dirB, link);
            expect(key('write_file', { Path: nestedPath })).not.toBe(nestedInitial);
            expect(key('run_command', { CommandLine: 'ls', Cwd: link })).not.toBe(cmdInitial);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('keys MCP calls by server and tool without confusing names containing underscores', () => {
        const target = { ServerName: 'one_two', ToolName: 'three' };
        const granted = key('call_mcp_tool', target);
        expect(granted).toBeTruthy();
        expect(key('mcp__one_two__three', { id: 'next' })).toBe(granted);
        expect(key('call_mcp_tool', { ServerName: 'one', ToolName: 'two_three' })).not.toBe(granted);
        expect(key('call_mcp_tool', { ...target, ToolName: 'four' })).not.toBe(granted);
        expect(key('call_mcp_tool', target, { nativeArgs: { ...target, ServerName: 'other' } })).toBeNull();
        expect(key('mcp_one_two_three', { id: 1 })).toBe(key('mcp_one_two_three', { id: 2 }));
        expect(key('mcp_one_two_three', { id: 1 })).not.toBe(granted);
        // Untrusted tool args on an ambiguous single-underscore direct tool
        // must not spoof a call_mcp_tool grant for a different server split.
        expect(key('mcp_one_two_three', target)).toBeNull();
        // Same tool name on different servers stays isolated.
        expect(key('mcp_other_inspect_peer', { id: 1 })).not.toBe(key('mcp_hapi_inspect_peer', { id: 1 }));
        expect(key('call_mcp_tool', { ServerName: 'github', ToolName: 'search' }))
            .not.toBe(key('call_mcp_tool', { ServerName: 'gitlab', ToolName: 'search' }));
        expect(key('call_mcp_tool', { ServerName: 'one' })).toBeNull();
        expect(key('run_command', target)).toBeNull();
    });

    it('does not infer a grant from display text or unsupported interactions', () => {
        expect(key('ask_question', { questions: ['OK?'] })).toBeNull();
        expect(key('ask_permission', { action: 'custom', target: 'computer.example' })).toBeNull();
        expect(key('unknown', {}, { title: 'MCP Tool inspect_peer' })).toBeNull();
        expect(key('search_web', { query: '' })).toBeNull();
        expect(key('search_web', { query: 'foo', domain: 'a' })).not.toBe(key('search_web', { query: 'foo', domain: 'b' }));
    });
});
