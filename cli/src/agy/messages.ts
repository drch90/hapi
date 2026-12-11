import { isObject } from '@hapi/protocol';
import type { AgentMessage } from '@/agent/types';
import { QUESTION_TOOL_NAME, questionCardInputFromToolCall } from './agyQuestion';

type ToolCall = Extract<AgentMessage, { type: 'tool_call' }>;

/** Preserve native arguments and real call IDs while supplying HAPI's command,
 * file, search and question fields. Native Plan artifacts use write_file(Path, Content). */
export function normalizeAgyTool(message: ToolCall): ToolCall {
    const input = message.input;
    // Eager MCP tools own their argument names, including names like CommandLine.
    if (message.name.startsWith('mcp_') || !isObject(input)) return message;
    if (message.name === 'ask_question' || message.name === QUESTION_TOOL_NAME || /\bask_question\b/.test(message.name)) {
        const cardInput = questionCardInputFromToolCall(input);
        if (cardInput) return { ...message, name: QUESTION_TOOL_NAME, input: cardInput };
    }
    if (typeof input.CommandLine === 'string') {
        return { ...message, name: 'Bash', input: { ...input, command: input.CommandLine,
            ...(typeof input.Cwd === 'string' ? { cwd: input.Cwd } : {}),
            ...(typeof input.toolSummary === 'string' && input.toolSummary ? { description: input.toolSummary } : {}) } };
    }
    const path = typeof input.TargetFile === 'string' ? input.TargetFile : typeof input.Path === 'string' ? input.Path : undefined;
    if (path) {
        const content = typeof input.CodeContent === 'string' ? input.CodeContent : typeof input.Content === 'string' ? input.Content : undefined;
        if (content !== undefined && (message.name === 'write_file' || typeof input.CodeContent === 'string')) {
            return { ...message, name: 'Write', input: { ...input, file_path: path, content } };
        }
        const oldString = typeof input.TargetContent === 'string' ? input.TargetContent : typeof input.Target === 'string' ? input.Target : undefined;
        const newString = typeof input.ReplacementContent === 'string' ? input.ReplacementContent : typeof input.Replacement === 'string' ? input.Replacement : undefined;
        if (oldString !== undefined && newString !== undefined) {
            return { ...message, name: 'Edit', input: { ...input, file_path: path, old_string: oldString, new_string: newString } };
        }
        if (message.name === 'edit_file' && Array.isArray(input.Edits)) {
            const edits = input.Edits
                .filter(isObject)
                .filter(edit => typeof edit.Target === 'string' && typeof edit.Replacement === 'string')
                .map(edit => ({ old_string: edit.Target as string, new_string: edit.Replacement as string }));
            if (edits.length === 1) {
                return { ...message, name: 'Edit', input: { ...input, file_path: path, old_string: edits[0]!.old_string, new_string: edits[0]!.new_string } };
            }
            if (edits.length > 1) {
                return { ...message, name: 'MultiEdit', input: { ...input, file_path: path, edits } };
            }
        }
    }
    const readPath = typeof input.AbsolutePath === 'string' ? input.AbsolutePath : typeof input.Path === 'string' ? input.Path : undefined;
    if ((message.kind === 'read' || message.name === 'view_file' || message.name === 'read_file') && readPath) {
        return { ...message, name: 'Read', input: { ...input, file_path: readPath,
            ...(typeof input.StartLine === 'number' ? { offset: input.StartLine } : {}),
            ...(typeof input.StartLine === 'number' && typeof input.EndLine === 'number'
                ? { limit: input.EndLine - input.StartLine + 1 } : {}) } };
    }
    if (typeof input.Query === 'string' && typeof input.SearchPath === 'string') {
        return { ...message, name: 'Grep', input: { ...input, pattern: input.Query, path: input.SearchPath } };
    }
    if (typeof input.DirectoryPath === 'string') {
        return { ...message, name: 'LS', input: { ...input, path: input.DirectoryPath } };
    }
    if (message.name === 'search_web' && typeof input.query === 'string') {
        return { ...message, name: 'WebSearch', input: { ...input, query: input.query } };
    }
    if (message.name === 'invoke_subagent' && typeof input.Prompt === 'string') {
        return { ...message, name: 'Task', input: { ...input,
            ...(typeof input.Role === 'string' ? { description: input.Role } : {}),
            prompt: input.Prompt,
            ...(typeof input.TypeName === 'string' ? { subagent_type: input.TypeName } : {}) } };
    }
    return message;
}
