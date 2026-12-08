import { describe, expect, it } from 'vitest';
import { normalizeAgyTool } from './messages';

describe('Antigravity native tool presentation', () => {
    it.each([
        [{ CommandLine: 'git status', Cwd: '/repo' }, 'execute', 'Bash', { command: 'git status', cwd: '/repo' }],
        [{ AbsolutePath: '/repo/file', StartLine: 10, EndLine: 20 }, 'read', 'Read', { file_path: '/repo/file', offset: 10, limit: 11 }],
        [{ TargetFile: '/repo/file', CodeContent: 'new' }, 'edit', 'Write', { file_path: '/repo/file', content: 'new' }],
        [{ TargetFile: '/repo/file', TargetContent: 'old', ReplacementContent: 'new' }, 'edit', 'Edit', { old_string: 'old', new_string: 'new' }],
        [{ Query: 'TODO', SearchPath: '/repo' }, 'search', 'Grep', { pattern: 'TODO', path: '/repo' }],
        [{ DirectoryPath: '/repo' }, 'read', 'LS', { path: '/repo' }],
    ] as const)('normalizes native arguments for %s', (input, kind, name, expected) => {
        expect(normalizeAgyTool({ type: 'tool_call', id: 'call', name: 'native prose title', kind, status: 'in_progress', input }))
            .toMatchObject({ id: 'call', name, input: expected, status: 'in_progress' });
    });

    it('renders native Plan artifacts as file writes while retaining their feedback metadata', () => {
        const artifact = { RequestFeedback: true, UserFacing: true };
        expect(normalizeAgyTool({ type: 'tool_call', id: 'native-plan-call', name: 'write_file', status: 'in_progress',
            input: { Path: '/brain/plan.md', Content: '# Plan', ArtifactMetadata: artifact } }))
            .toMatchObject({ id: 'native-plan-call', name: 'Write', input: { file_path: '/brain/plan.md', content: '# Plan', ArtifactMetadata: artifact } });
    });

    it('normalizes agy 1.5.x read_file, edit_file, search_web, invoke_subagent, and run_command summaries', () => {
        expect(normalizeAgyTool({ type: 'tool_call', id: 'r1', name: 'read_file', status: 'in_progress',
            input: { Path: '/repo/a.ts', StartLine: 5, EndLine: 10 } }))
            .toMatchObject({ name: 'Read', input: { file_path: '/repo/a.ts', offset: 5, limit: 6 } });
        expect(normalizeAgyTool({ type: 'tool_call', id: 'e1', name: 'edit_file', status: 'in_progress',
            input: { Path: '/repo/a.ts', Target: 'foo', Replacement: '' } }))
            .toMatchObject({ name: 'Edit', input: { file_path: '/repo/a.ts', old_string: 'foo', new_string: '' } });
        expect(normalizeAgyTool({ type: 'tool_call', id: 'e2', name: 'edit_file', status: 'in_progress',
            input: { Path: '/repo/a.ts', Edits: [{ Target: 'old', Replacement: 'new' }] } }))
            .toMatchObject({ name: 'Edit', input: { file_path: '/repo/a.ts', old_string: 'old', new_string: 'new' } });
        expect(normalizeAgyTool({ type: 'tool_call', id: 'e3', name: 'edit_file', status: 'pending',
            input: { Path: '/repo/a.ts', Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }] } }))
            .toMatchObject({ name: 'MultiEdit', input: { file_path: '/repo/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] } });
        expect(normalizeAgyTool({ type: 'tool_call', id: 's1', name: 'search_web', status: 'in_progress',
            input: { query: 'hapi' } }))
            .toMatchObject({ name: 'WebSearch', input: { query: 'hapi' } });
        expect(normalizeAgyTool({ type: 'tool_call', id: 't1', name: 'invoke_subagent', status: 'in_progress',
            input: { Role: 'Researcher', Prompt: 'Inspect', TypeName: 'research' } }))
            .toMatchObject({ name: 'Task', input: { description: 'Researcher', prompt: 'Inspect', subagent_type: 'research' } });
        expect(normalizeAgyTool({ type: 'tool_call', id: 'c1', name: 'run_command', status: 'in_progress',
            input: { CommandLine: 'ls', toolSummary: 'List files' } }))
            .toMatchObject({ name: 'Bash', input: { command: 'ls', description: 'List files' } });
    });

    it('normalizes native ask_question payloads to AskUserQuestion cards', () => {
        const input = {
            questions: [
                {
                    is_multi_select: false,
                    options: ['(Recommended) Auto save', 'Prompt save dialog'],
                    question: 'How should export choose a save location?'
                },
                {
                    is_multi_select: true,
                    options: ['Remember', 'Reset'],
                    question: 'Remember checkbox state?'
                }
            ]
        };
        expect(normalizeAgyTool({ type: 'tool_call', id: 'q1', name: 'ask_question', status: 'pending', input }))
            .toEqual({
                type: 'tool_call',
                id: 'q1',
                name: 'AskUserQuestion',
                status: 'pending',
                input: {
                    questions: [
                        {
                            question: 'How should export choose a save location?',
                            header: null,
                            options: [
                                { label: '(Recommended) Auto save', description: null },
                                { label: 'Prompt save dialog', description: null }
                            ],
                            multiSelect: false
                        },
                        {
                            question: 'Remember checkbox state?',
                            header: null,
                            options: [
                                { label: 'Remember', description: null },
                                { label: 'Reset', description: null }
                            ],
                            multiSelect: true
                        }
                    ]
                }
            });
    });
});
