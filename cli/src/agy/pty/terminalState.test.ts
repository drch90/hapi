import { describe, expect, it } from 'vitest';
import { AgyTerminalScreen, matchesWrappedSegments, readAgyTerminalState } from './terminalState';
import { permissionOption } from './nativeProcess';

function paint(lines: string[], cursor = { row: lines.length - 3, col: 2 }): AgyTerminalScreen {
    const screen = new AgyTerminalScreen(100, 30);
    screen.write(`\x1b[H\x1b[2J${lines.join('\r\n')}\x1b[${cursor.row + 1};${cursor.col + 1}H`);
    return screen;
}
const separator = '─'.repeat(100);

describe('Antigravity native terminal state', () => {
    it('matches hard line breaks only at rendered segment boundaries', () => {
        const segments = ['Save locally', 'Use the project directory'];
        for (const separator of ['\n', '\r\n', '\r', ' \n\n  \t']) {
            expect(matchesWrappedSegments(`Save locally${separator}Use the project directory`, segments)).toBe(true);
        }
        expect(matchesWrappedSegments('Save  locally\nUse the project directory', segments)).toBe(false);
        expect(matchesWrappedSegments('Save locally  Use the project directory', segments)).toBe(false);
        expect(matchesWrappedSegments('Save locally\nUse another directory', segments)).toBe(false);
    });

    it('uses current screen paints rather than old prompt or approval output', () => {
        const screen = paint([separator, '>', separator, '? for shortcuts  auto · Model · high']);
        expect(readAgyTerminalState(screen)).toMatchObject({ kind: 'prompt', busy: false, mode: 'auto', editor: '' });
        screen.write('\x1b[H\x1b[2Jnew screen');
        expect(readAgyTerminalState(screen).kind).toBe('other');
    });

    it('handles split CSI and OSC sequences and terminal query replies', () => {
        const screen = new AgyTerminalScreen(80, 24);
        screen.write('old\x1b[');
        screen.write('2J\x1b[Hnew\x1b]11;');
        screen.write('?\x07\x1b[6n');
        expect(screen.lines()[0]).toBe('new');
        expect(screen.takeResponses()).toEqual(['\x1b]11;rgb:0000/0000/0000\x07', '\x1b[1;4R']);
    });

    it.each(['Plan mode: research & plan only', 'Auto mode: edits & safe commands auto-approved', 'Accept-edits mode: file edits auto-approved', 'Default mode: ask permission'])('treats the native hint "%s" as a placeholder at an empty cursor', hint => {
        const screen = paint([separator, `> ${hint} (shift+tab to cycle)`, separator, '? for shortcuts  plan · Model · high'], { row: 1, col: 2 });
        expect(readAgyTerminalState(screen)).toMatchObject({ editor: '', mode: 'plan' });
    });

    it('keeps the turn busy while immediate guidance waits for a tool boundary', () => {
        const screen = paint([separator, '>', separator, 'Press up to edit queued messages  auto · Model · high']);
        expect(readAgyTerminalState(screen)).toMatchObject({ kind: 'prompt', busy: true, mode: 'auto' });
    });

    it('recognizes the editor after native hides shortcut hints on paste', () => {
        const screen = paint([separator, '> Run exactly the requested command.', separator, '                                             Gemini 3.8 Flash · low'], { row: 1, col: 35 });
        expect(readAgyTerminalState(screen)).toMatchObject({ kind: 'prompt', editor: 'Run exactly the requested command.', editing: true });
    });

    it.each(['  ? for shortcuts  Model', '? for help  plan · Model', 'Press ESC to cancel  Model', '  escape to interrupt  Model'])('reads padded and alternate footer hints: %s', footer => {
        const screen = paint([separator, '>', separator, footer], { row: 1, col: 2 });
        const state = readAgyTerminalState(screen);
        expect(state).toMatchObject({ kind: 'prompt', editor: '', busy: /cancel|interrupt/i.test(footer) });
        expect(state.editing).toBeUndefined();
    });

    it('recognizes an empty editor with hidden hints or a delayed footer without treating it as editing', () => {
        const hidden = paint([separator, '>', separator, '                                             Gemini · low'], { row: 1, col: 2 });
        expect(readAgyTerminalState(hidden)).toMatchObject({ kind: 'prompt', editor: '', busy: false });
        expect(readAgyTerminalState(hidden).editing).toBeUndefined();
        const missing = paint([separator, '> ', separator], { row: 1, col: 2 });
        expect(readAgyTerminalState(missing)).toMatchObject({ kind: 'prompt', editor: '', busy: false });
        expect(readAgyTerminalState(paint([separator, '> ', separator, 'Further model output'], { row: 3, col: 4 })).kind).toBe('other');
    });

    it.each(['Type a message...', 'Ask me anything…', 'Run tests to verify the fix'])('recognizes the empty native placeholder or suggestion %s only at the idle empty cursor', text => {
        expect(readAgyTerminalState(paint([separator, `> ${text}`, separator, '? for shortcuts'], { row: 1, col: 2 })).editor).toBe('');
        expect(readAgyTerminalState(paint([separator, `> ${text}`, separator, '                                      Gemini'], { row: 1, col: text.length + 2 })).editor).toBe(text);
    });

    it('preserves multiline editor content even if the shortcut footer is still visible at col 2', () => {
        const screen = paint([separator, '> first line', '  second line', separator, '? for shortcuts  Model'], { row: 1, col: 2 });
        expect(readAgyTerminalState(screen)).toMatchObject({ kind: 'prompt', editor: 'first line\nsecond line' });
    });

    it('recognizes slash completion separately from model work or permission input', () => {
        const screen = paint([separator, '> /compact', separator, '> /compact  Compact the conversation', '',
            '  ↑/↓ Navigate · enter Select · tab Complete', 'esc to cancel  Model'], { row: 1, col: 10 });
        expect(readAgyTerminalState(screen)).toMatchObject({ kind: 'command', editor: '/compact', busy: false });
        expect(readAgyTerminalState(paint(['> /compact', '↑/↓ Navigate · enter Select · tab Complete'])).kind).toBe('other');
    });

    it('recognizes the native empty-compaction notice with its cursor in the footer, keeping identical pasted user text', () => {
        const lines = [separator, '> Nothing to compact yet.', separator, '? for shortcuts  Model'];
        expect(readAgyTerminalState(paint(lines, { row: 3, col: 15 })).editor).toBe('');
        const pasted = [...lines.slice(0, 3), '                                             Model'];
        expect(readAgyTerminalState(paint(pasted, { row: 1, col: 24 })).editor).toBe('Nothing to compact yet.');
    });

    it('does not let prose mentioning shortcuts or modes become a prompt', () => {
        const screen = paint(['The answer includes esc to cancel and auto · Model', '> quoted user input']);
        expect(readAgyTerminalState(screen).kind).toBe('other');
    });

    it('reads one-time decisions without choosing a native persistent rule', () => {
        const screen = paint(['Command', 'Requesting permission for:', '  echo hello', '', 'Run this command?',
            '> 1. Yes, run command', '  2. Yes, and always allow in this conversation',
            '  3. Yes, and always allow (Persist to settings.json)', '  4. No, cancel', '↑/↓ Navigate · tab Amend', 'esc to cancel']);
        const state = readAgyTerminalState(screen);
        expect(state.kind).toBe('permission');
        expect(state.permission?.target).toBe('echo hello');
        expect(permissionOption(state.permission!, 'approved')).toBe(1);
        expect(permissionOption(state.permission!, 'denied')).toBe(4);
        expect(permissionOption({ ...state.permission!, options: state.permission!.options.slice(1) }, 'approved')).toBeNull();
        const identity = state.permission!.identity;
        screen.write('\x1b[6;1H  \x1b[9;1H>');
        expect(readAgyTerminalState(screen).permission?.identity).toBe(identity);
        expect(readAgyTerminalState(screen).permission?.selected).toBe(4);
    });

    it('restores the primary screen after alternate-screen dialogs and tracks Unicode width', () => {
        const screen = new AgyTerminalScreen(80, 24);
        screen.write('中a\x1b[?1049hlogin\x1b[?1049l');
        expect(screen.lines()[0]).toBe('中a');
        expect(screen.cursor.col).toBe(3);
        expect(screen.alternate).toBe(false);
    });

    it('reads single-select, multi-select, and write-in ask_question dialogs without matching scrollback', () => {
        const single = paint([
            separator,
            'Question 1/2: 扫描完成后触发“自动导出”时，在桌面端希望如何确定保存位置？',
            '> 1. (Recommended) 自动保存到原视频同目录',
            '  2. 在扫描完成后自动打开导出窗口（按 esc Back / Submit）',
            '  3. Write-in...',
            '↑/↓ Navigate · → Next · enter Submit · esc Skip',
            'esc to cancel                                              Gemini 3.8 Flash · low',
        ]);
        expect(readAgyTerminalState(single)).toMatchObject({
            kind: 'question',
            busy: true,
            question: {
                index: 1,
                total: 2,
                prompt: '扫描完成后触发“自动导出”时，在桌面端希望如何确定保存位置？',
                multiSelect: false,
                selected: 1,
                writingIn: false,
                options: [
                    { index: 1, text: '(Recommended) 自动保存到原视频同目录', checked: false, writeIn: false },
                    { index: 2, text: '在扫描完成后自动打开导出窗口（按 esc Back / Submit）', checked: false, writeIn: false },
                    { index: 3, text: 'Write-in...', checked: false, writeIn: true },
                ],
            },
        });

        const multi = paint([
            separator,
            'Question 2/2: Pick flags',
            '  1. [x] Remember',
            '> 2. [ ] Auto export',
            '  3. Write-in...',
            '↑/↓ Navigate · ← Back · space Toggle · enter Submit All · esc Skip',
        ]);
        expect(readAgyTerminalState(multi)).toMatchObject({
            kind: 'question',
            question: {
                index: 2,
                total: 2,
                multiSelect: true,
                selected: 2,
                writingIn: false,
                options: [
                    { index: 1, text: 'Remember', checked: true, writeIn: false },
                    { index: 2, text: 'Auto export', checked: false, writeIn: false },
                    { index: 3, text: 'Write-in...', checked: false, writeIn: true },
                ],
            },
        });

        const writeIn = paint([
            separator,
            'Question 1/1: Pick one',
            '  1. Alpha',
            '> 2. Write-in...',
            '  Your answer: custom reply',
            'enter Submit · esc Back',
        ]);
        expect(readAgyTerminalState(writeIn)).toMatchObject({
            kind: 'question',
            question: { writingIn: true, writeInText: 'custom reply', selected: 2 },
        });

        // Completed question text in scrollback above an active prompt must not match.
        const scrollback = paint([
            'Question 1/1: Old question',
            '> 1. Alpha',
            '  2. Write-in...',
            '↑/↓ Navigate · enter Submit · esc Skip',
            separator,
            '>',
            separator,
            '? for shortcuts  auto · Model',
        ]);
        expect(readAgyTerminalState(scrollback).kind).toBe('prompt');
    });

    it('reads file edit confirmations and selects only one-time allow/deny options in agy 1.5.26 menus', () => {
        const fileEdit = paint([
            'Edit: src/app.ts',
            '- old',
            '+ new',
            'Accept this file edit?',
            '> 1. Yes, accept this change',
            '  2. Yes, and tell Antigravity CLI what to do next',
            '  3. Yes, use Auto mode until you exit, and tell Antigravity CLI what to do next',
            '  4. No, reject this change',
            '  5. No, and tell Antigravity CLI what to do differently',
            '  6. No, and always deny for src/app.ts in this conversation',
            '↑/↓ Navigate · enter Submit',
        ]);
        const state = readAgyTerminalState(fileEdit);
        expect(state.kind).toBe('permission');
        expect(state.permission?.target).toBe('src/app.ts');
        expect(permissionOption(state.permission!, 'approved')).toBe(1);
        expect(permissionOption(state.permission!, 'denied')).toBe(4);

        const outside = paint([
            'Requesting permission for:',
            '  /etc/hosts',
            'Reason: outside workspace',
            'Allow access to this file?',
            '> 1. Yes, allow access',
            '  2. Yes, and always allow non-workspace access',
            '  3. No, deny access',
            '  4. No, and tell Antigravity CLI what to do differently',
            '↑/↓ Navigate · enter Submit',
        ]);
        const outsideState = readAgyTerminalState(outside);
        expect(outsideState.permission?.target).toBe('/etc/hosts');
        expect(permissionOption(outsideState.permission!, 'approved')).toBe(1);
        expect(permissionOption(outsideState.permission!, 'denied')).toBe(3);

        // Completed file confirmation menu left above a live prompt box must not mask the prompt.
        const completedFileAbovePrompt = paint([
            'Edit: src/app.ts',
            '- old',
            '+ new',
            'Accept this file edit?',
            '> 1. Yes, accept this change',
            '  2. No, reject this change',
            '↑/↓ Navigate · enter Submit',
            separator,
            '>',
            separator,
            '? for shortcuts  auto · Model',
        ]);
        expect(readAgyTerminalState(completedFileAbovePrompt)).toMatchObject({ kind: 'prompt', busy: false, editor: '' });

        // Completed file confirmation menu followed by non-footer prose must not stay active.
        const completedFileAboveProse = paint([
            'Edit: src/app.ts',
            'Accept this file edit?',
            '> 1. Yes, accept this change',
            '  2. No, reject this change',
            '↑/↓ Navigate · enter Submit',
            'Applied edit to src/app.ts.',
        ]);
        expect(readAgyTerminalState(completedFileAboveProse).kind).toBe('other');

        // An earlier permission block in scrollback must not shadow a newer live file edit menu.
        const newerFileMenu = paint([
            'Requesting permission for:',
            '  echo old',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
            'Done running command.',
            'Edit: src/new.ts',
            'Accept this file edit?',
            '> 1. Yes, accept this change',
            '  2. No, reject this change',
            '↑/↓ Navigate · enter Submit',
        ]);
        expect(readAgyTerminalState(newerFileMenu)).toMatchObject({
            kind: 'permission',
            permission: { target: 'src/new.ts', question: 'Accept this file edit?' },
        });
    });

    it('preserves exact text across terminal wraps inside long arguments and Chinese questions', () => {
        const longCmd = 'python3 /workspace/scripts/export_video.py --output=/workspace/output/very_long_filename_without_spaces_1234567890.mp4 --preset fast';
        const cmdScreen = new AgyTerminalScreen(80, 24);
        cmdScreen.write([
            '\x1b[H\x1b[2JRequesting permission for:',
            `  ${longCmd}`,
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ].join('\r\n'));
        expect(readAgyTerminalState(cmdScreen)).toMatchObject({
            kind: 'permission',
            permission: { target: longCmd, question: 'Run this command?' },
        });

        // Wrap right on a space boundary at column 80 must keep that exact space.
        const spaceWrapCmd = `echo ${'a'.repeat(72)} tail`;
        const spaceScreen = new AgyTerminalScreen(80, 24);
        spaceScreen.write([
            '\x1b[H\x1b[2JRequesting permission for:',
            `  ${spaceWrapCmd}`,
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ].join('\r\n'));
        expect(readAgyTerminalState(spaceScreen)).toMatchObject({
            kind: 'permission',
            permission: { target: spaceWrapCmd },
        });

        // Wide CJK characters wrapping across column 80 (including odd-column early wrap)
        // must not get a bogus space inserted between characters.
        const cnPrompt = '扫描完成后触发“自动导出”时，在桌面端希望如何确定保存位置以及是否沿用此前在导出窗口中选过的目录路径？';
        const cnOption = '(Recommended) 自动保存到原视频同目录默认不重名文件（如 原名_delogo.mp4），不弹另存为窗口；若此前已在导出窗口选过位置则沿用';
        const cnScreen = new AgyTerminalScreen(80, 24);
        cnScreen.write([
            '\x1b[H\x1b[2J' + `Question 1/2: ${cnPrompt}`,
            `> 1. ${cnOption}`,
            '  2. 仅打开导出窗口',
            '  3. Write-in...',
            '↑/↓ Navigate · → Next · enter Submit · esc Skip',
        ].join('\r\n'));
        expect(readAgyTerminalState(cnScreen)).toMatchObject({
            kind: 'question',
            question: {
                index: 1,
                total: 2,
                prompt: cnPrompt,
                options: [
                    { index: 1, text: cnOption, writeIn: false },
                    { index: 2, text: '仅打开导出窗口', writeIn: false },
                    { index: 3, text: 'Write-in...', writeIn: true },
                ],
            },
        });

        // Explicit TUI newline-wrapped Chinese prose/options must also join without a space.
        const tuiWrapped = paint([
            'Question 1/1: 扫描完成后触发“自动导',
            '  出”时如何保存？',
            '> 1. 自动保存到原视频同目',
            '     录默认文件',
            '  2. Write-in...',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ]);
        expect(readAgyTerminalState(tuiWrapped)).toMatchObject({
            kind: 'question',
            question: {
                prompt: '扫描完成后触发“自动导出”时如何保存？',
                options: [
                    { index: 1, text: '自动保存到原视频同目录默认文件', writeIn: false },
                    { index: 2, text: 'Write-in...', writeIn: true },
                ],
            },
        });

        // Deleting a wrapped continuation row (CSI M) must invalidate the preceding row's wrap link
        // so a dialog shifted up beneath it remains recognized.
        const redrawScreen = new AgyTerminalScreen(40, 12);
        redrawScreen.write('\x1b[H\x1b[2J' + 'x'.repeat(55) + '\r\n');
        redrawScreen.write([
            'Question 1/1: Pick one?',
            '> 1. Alpha',
            '  2. Write-in...',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ].join('\r\n'));
        // Delete row 2 (1-based), the wrapped continuation of row 1, shifting Question 1/1 up.
        redrawScreen.write('\x1b[2;1H\x1b[M');
        expect(readAgyTerminalState(redrawScreen)).toMatchObject({
            kind: 'question',
            question: { index: 1, total: 1, prompt: 'Pick one?' },
        });

        // Erasing a wrapped continuation row from column 1 with CSI 0K (\x1b[K)
        // must also clear the incoming wrap link from the preceding row.
        const eraseLineScreen = new AgyTerminalScreen(40, 12);
        eraseLineScreen.write('\x1b[H\x1b[2J' + 'x'.repeat(55) + '\r\n');
        eraseLineScreen.write('\x1b[2;1H\x1b[K' + [
            'Question 1/1: Pick one?',
            '> 1. Alpha',
            '  2. Write-in...',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ].join('\r\n'));
        expect(readAgyTerminalState(eraseLineScreen)).toMatchObject({
            kind: 'question',
            question: { index: 1, total: 1, prompt: 'Pick one?' },
        });

        // Mixed-language explicit wrap boundaries resolve against exact transcript text
        // without stripping real spaces or conflating internal whitespace.
        const mixedWrapped = paint([
            'Question 1/1: 选择保存路径',
            '  README.md',
            '> 1. (Recommended)',
            '     自动保存',
            '  2. Write-in...',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ]);
        const mixedState = readAgyTerminalState(mixedWrapped);
        expect(mixedState.kind).toBe('question');
        expect(matchesWrappedSegments('选择保存路径 README.md', mixedState.question!.promptSegments!)).toBe(true);
        expect(matchesWrappedSegments('选择保存路径README.md', mixedState.question!.promptSegments!)).toBe(true);
        expect(matchesWrappedSegments('选择保存路径  README.md', mixedState.question!.promptSegments!)).toBe(false);
        expect(matchesWrappedSegments('(Recommended) 自动保存', mixedState.question!.options[0]!.segments!)).toBe(true);

        // Choice-only dialog without a Write-in row must not misclassify the last option as writeIn,
        // and horizontal rules between prompt and option 1 must not pollute promptParts.
        const choiceOnly = paint([
            'Question 1/1: Confirm deploy?',
            separator,
            '> 1. Yes',
            '  2. No',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ]);
        expect(readAgyTerminalState(choiceOnly)).toMatchObject({
            kind: 'question',
            question: {
                prompt: 'Confirm deploy?',
                options: [
                    { index: 1, text: 'Yes', writeIn: false },
                    { index: 2, text: 'No', writeIn: false },
                ],
            },
        });

        // Full-row erase via CSI X from column 1 must also clear the preceding row's wrap link.
        const eraseCharsScreen = new AgyTerminalScreen(40, 12);
        eraseCharsScreen.write('\x1b[H\x1b[2J' + 'x'.repeat(55) + '\r\n');
        eraseCharsScreen.write('\x1b[2;1H\x1b[40X' + [
            'Question 1/1: Pick one?',
            '> 1. Alpha',
            '  2. Write-in...',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ].join('\r\n'));
        expect(readAgyTerminalState(eraseCharsScreen)).toMatchObject({
            kind: 'question',
            question: { index: 1, total: 1, prompt: 'Pick one?' },
        });

        // Multiline command framing removal must preserve inner indentation and internal blank lines.
        const multilineBlock = paint([
            'Requesting permission for:',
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
        ]);
        expect(readAgyTerminalState(multilineBlock)).toMatchObject({
            kind: 'permission',
            permission: {
                target: "python3 -c '\nif True:\n    print(\"hi\")\n\nprint(\"done\")\n'",
                question: 'Run this command?',
            },
        });

        const multilineFirstIndentOnly = paint([
            'Requesting permission for:',
            "  python3 -c '",
            'if True:',
            '    print("hi")',
            '',
            'print("done")',
            "'",
            '',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ]);
        expect(readAgyTerminalState(multilineFirstIndentOnly)).toMatchObject({
            kind: 'permission',
            permission: {
                target: "python3 -c '\nif True:\n    print(\"hi\")\n\nprint(\"done\")\n'",
                question: 'Run this command?',
            },
        });

        // Literal trailing spaces, whitespace-only lines, and literal tabs written to the PTY must be preserved.
        const trailingAndWhitespaceLine = paint([
            'Requesting permission for:',
            "  printf 'hello ",
            '     ',
            "  \tworld'",
            '',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ]);
        expect(readAgyTerminalState(trailingAndWhitespaceLine)).toMatchObject({
            kind: 'permission',
            permission: {
                target: "printf 'hello \n   \n\tworld'",
                question: 'Run this command?',
            },
        });

        // Tab-indented multiline command preserves literal tabs without expanding them to spaces.
        const tabIndented = paint([
            'Requesting permission for:',
            "  python3 -c '",
            '  if True:',
            '  \tprint("a\tb")',
            "  '",
            '',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ]);
        expect(readAgyTerminalState(tabIndented)).toMatchObject({
            kind: 'permission',
            permission: {
                target: "python3 -c '\nif True:\n\tprint(\"a\tb\")\n'",
                question: 'Run this command?',
            },
        });

        // A horizontal tab during cursor-addressed redraw must move the cursor without
        // erasing existing text on that row.
        const tabRedraw = new AgyTerminalScreen(80, 12);
        tabRedraw.write([
            '\x1b[H\x1b[2JRequesting permission for:',
            '  echo ok',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ].join('\r\n'));
        // Move to row 1 col 1 and jump across "Requesting permission for:" with a tab.
        tabRedraw.write('\x1b[1;1H\t');
        expect(tabRedraw.lines()[0]).toBe('Requesting permission for:');
        expect(readAgyTerminalState(tabRedraw)).toMatchObject({
            kind: 'permission',
            permission: { target: 'echo ok', question: 'Run this command?' },
        });
    });
});
