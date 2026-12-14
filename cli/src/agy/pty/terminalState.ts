import { PEER_TOOL_NAMES } from '@/modules/common/peerTools';

/** A bounded VT screen for agy's native TUI. Decisions use the current screen,
 * not text that a previous paint left in the output stream. */
export class AgyTerminalScreen {
    private cells: string[][];
    private tabSpans: number[][];
    private lineLengths: number[];
    private wrapCols: Array<number | null>;
    private primary: { cells: string[][]; tabSpans: number[][]; lineLengths: number[]; wrapCols: Array<number | null> } | null = null;
    private row = 0;
    private col = 0;
    private saved = { row: 0, col: 0 };
    private scrollTop = 0;
    private scrollBottom: number;
    private pending = '';
    private responses: string[] = [];
    private wrap = false;
    revision = 0;

    constructor(public cols = 160, public rows = 48) {
        this.cells = this.blankScreen();
        this.tabSpans = this.blankTabScreen();
        this.lineLengths = this.blankLengths();
        this.wrapCols = this.blankWraps();
        this.scrollBottom = rows - 1;
    }

    private blankLine(): string[] { return Array<string>(this.cols).fill(' '); }
    private blankTabLine(): number[] { return Array<number>(this.cols).fill(0); }
    private blankScreen(): string[][] { return Array.from({ length: this.rows }, () => this.blankLine()); }
    private blankTabScreen(): number[][] { return Array.from({ length: this.rows }, () => this.blankTabLine()); }
    private blankLengths(): number[] { return Array<number>(this.rows).fill(0); }
    private blankWraps(): Array<number | null> { return Array<number | null>(this.rows).fill(null); }
    get alternate(): boolean { return this.primary !== null; }
    get cursor(): { row: number; col: number } { return { row: this.row, col: this.col }; }
    lines(): string[] { return this.cells.map(line => line.join('').trimEnd()); }

    private readRow(row: number, limit: number): string {
        const rowCells = this.cells[row]!;
        const rowTabs = this.tabSpans[row]!;
        let out = '';
        let col = 0;
        while (col < limit) {
            const span = rowTabs[col] ?? 0;
            if (span > 0 && col + span <= limit) {
                out += '\t';
                col += span;
            } else {
                out += rowCells[col]!;
                col++;
            }
        }
        return out;
    }

    logicalLines(): string[] {
        const result: string[] = [];
        let current = '';
        for (let r = 0; r < this.rows; r++) {
            const wrapAt = this.wrapCols[r];
            if (wrapAt !== null && wrapAt !== undefined && r < this.rows - 1) {
                current += this.readRow(r, wrapAt);
            } else {
                const len = this.lineLengths[r] ?? 0;
                current += this.readRow(r, len);
                result.push(current);
                current = '';
            }
        }
        return result;
    }
    takeResponses(): string[] { return this.responses.splice(0); }

    resize(cols: number, rows: number): void {
        if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 20 || cols > 500 || rows < 10 || rows > 300) return;
        const resize = (screen: string[][]) => Array.from({ length: rows }, (_, row) =>
            Array.from({ length: cols }, (_, col) => screen[row]?.[col] ?? ' '));
        const resizeTabs = (screen: number[][]) => Array.from({ length: rows }, (_, row) =>
            Array.from({ length: cols }, (_, col) => {
                const span = screen[row]?.[col] ?? 0;
                return span > 0 && col + span <= cols ? span : 0;
            }));
        const resizeLengths = (lengths: number[]) => Array.from({ length: rows }, (_, row) => Math.min(cols, lengths[row] ?? 0));
        this.cells = resize(this.cells);
        this.tabSpans = resizeTabs(this.tabSpans);
        this.lineLengths = resizeLengths(this.lineLengths);
        this.wrapCols = Array<number | null>(rows).fill(null);
        if (this.primary) {
            this.primary = {
                cells: resize(this.primary.cells),
                tabSpans: resizeTabs(this.primary.tabSpans),
                lineLengths: resizeLengths(this.primary.lineLengths),
                wrapCols: Array<number | null>(rows).fill(null),
            };
        }
        this.cols = cols;
        this.rows = rows;
        this.scrollTop = 0;
        this.scrollBottom = rows - 1;
        this.move(this.row, this.col);
        this.revision++;
    }

    private clearTabsInRange(row: number, startCol: number, endCol: number): void {
        const rowTabs = this.tabSpans[row]!;
        for (let c = Math.max(0, startCol - 7); c < Math.min(this.cols, endCol); c++) {
            const span = rowTabs[c] ?? 0;
            if (span > 0 && c + span > startCol) rowTabs[c] = 0;
        }
    }

    private move(row: number, col: number): void {
        this.row = Math.min(this.rows - 1, Math.max(0, row));
        this.col = Math.min(this.cols - 1, Math.max(0, col));
        this.wrap = false;
    }

    private scroll(count: number): void {
        const amount = Math.min(Math.abs(count), this.scrollBottom - this.scrollTop + 1);
        for (let i = 0; i < amount; i++) {
            if (count > 0) {
                this.cells.splice(this.scrollTop, 1);
                this.cells.splice(this.scrollBottom, 0, this.blankLine());
                this.tabSpans.splice(this.scrollTop, 1);
                this.tabSpans.splice(this.scrollBottom, 0, this.blankTabLine());
                this.lineLengths.splice(this.scrollTop, 1);
                this.lineLengths.splice(this.scrollBottom, 0, 0);
                this.wrapCols.splice(this.scrollTop, 1);
                this.wrapCols.splice(this.scrollBottom, 0, null);
            } else {
                this.cells.splice(this.scrollBottom, 1);
                this.cells.splice(this.scrollTop, 0, this.blankLine());
                this.tabSpans.splice(this.scrollBottom, 1);
                this.tabSpans.splice(this.scrollTop, 0, this.blankTabLine());
                this.lineLengths.splice(this.scrollBottom, 1);
                this.lineLengths.splice(this.scrollTop, 0, 0);
                this.wrapCols.splice(this.scrollBottom, 1);
                this.wrapCols.splice(this.scrollTop, 0, null);
            }
        }
        if (amount > 0) {
            if (this.scrollTop > 0) this.wrapCols[this.scrollTop - 1] = null;
            this.wrapCols[this.scrollBottom] = null;
        }
    }

    private newline(softWrap = false): void {
        if (!softWrap) this.wrapCols[this.row] = null;
        if (this.row === this.scrollBottom) this.scroll(1);
        else this.row = Math.min(this.rows - 1, this.row + 1);
        this.wrap = false;
    }

    private putTab(): void {
        if (this.wrap) {
            this.wrapCols[this.row] = this.cols;
            this.col = 0;
            this.newline(true);
        }
        const nextCol = Math.min(this.cols, (Math.floor(this.col / 8) + 1) * 8);
        const span = nextCol - this.col;
        if (span > 0 && this.col >= this.lineLengths[this.row]!) {
            const rowCells = this.cells[this.row]!;
            let allBlank = true;
            for (let c = this.col; c < nextCol; c++) {
                if (rowCells[c] !== ' ') {
                    allBlank = false;
                    break;
                }
            }
            // Horizontal tab moves the cursor without erasing existing non-blank cells.
            // Only record a literal tab span when advancing past the current written end.
            if (allBlank) {
                this.clearTabsInRange(this.row, this.col, nextCol);
                this.tabSpans[this.row]![this.col] = span;
                this.lineLengths[this.row] = Math.max(this.lineLengths[this.row]!, nextCol);
            }
        }
        if (nextCol >= this.cols) {
            this.col = this.cols - 1;
            this.wrap = true;
        } else {
            this.move(this.row, nextCol);
        }
    }

    private put(char: string): void {
        const width = displayWidth(char);
        if (width === 0) {
            const col = Math.max(0, this.col - 1);
            this.cells[this.row]![col] += char;
            return;
        }
        if (this.wrap || this.col + width > this.cols) {
            this.wrapCols[this.row] = this.wrap ? this.cols : this.col;
            this.col = 0;
            this.newline(true);
        }
        this.clearTabsInRange(this.row, this.col, this.col + width);
        this.cells[this.row]![this.col] = char;
        if (width === 2) this.cells[this.row]![this.col + 1] = '';
        this.lineLengths[this.row] = Math.max(this.lineLengths[this.row]!, this.col + width);
        this.col += width;
        if (this.col >= this.cols) { this.col = this.cols - 1; this.wrap = true; }
    }

    write(data: string): void {
        const input = this.pending + data;
        this.pending = '';
        let offset = 0;
        while (offset < input.length) {
            const char = input[offset]!;
            if (char === '\x1b') {
                const start = offset;
                const kind = input[++offset];
                if (!kind) { this.pending = input.slice(start); break; }
                if (kind === '[') {
                    const end = input.slice(offset + 1).search(/[@-~]/);
                    if (end < 0) { this.pending = input.slice(start); break; }
                    const finish = offset + 1 + end;
                    this.csi(input.slice(offset + 1, finish), input[finish]!);
                    offset = finish + 1;
                    continue;
                }
                if (kind === ']' || kind === 'P' || kind === '^' || kind === '_') {
                    const tail = input.slice(offset + 1);
                    const end = tail.search(/\x07|\x1b\\/);
                    if (end < 0) { this.pending = input.slice(start); break; }
                    const value = tail.slice(0, end);
                    if (kind === ']' && value === '11;?') this.responses.push('\x1b]11;rgb:0000/0000/0000\x07');
                    if (kind === ']' && value === '10;?') this.responses.push('\x1b]10;rgb:ffff/ffff/ffff\x07');
                    offset += 1 + end + (tail[end] === '\x07' ? 1 : 2);
                    continue;
                }
                if ('()*+'.includes(kind)) {
                    if (offset + 1 >= input.length) { this.pending = input.slice(start); break; }
                    offset += 2;
                    continue;
                }
                if (kind === '7') this.saved = this.cursor;
                if (kind === '8') this.move(this.saved.row, this.saved.col);
                if (kind === 'D') this.newline();
                if (kind === 'M') {
                    if (this.row === this.scrollTop) this.scroll(-1);
                    else this.move(this.row - 1, this.col);
                }
                if (kind === 'c') { this.cells = this.blankScreen(); this.tabSpans = this.blankTabScreen(); this.lineLengths = this.blankLengths(); this.wrapCols = this.blankWraps(); this.move(0, 0); }
                offset++;
                continue;
            }
            offset++;
            if (char === '\r') { this.col = 0; this.wrap = false; }
            else if (char === '\n' || char === '\v' || char === '\f') this.newline();
            else if (char === '\b') this.move(this.row, this.col - 1);
            else if (char === '\t') this.putTab();
            else if (char >= ' ' && char !== '\x7f') {
                const point = input.codePointAt(offset - 1)!;
                const text = String.fromCodePoint(point);
                if (point > 0xffff) offset++;
                this.put(text);
            }
        }
        // An unterminated control string must not retain unbounded agent output.
        if (this.pending.length > 65_536) { this.pending = ''; this.cells = this.blankScreen(); this.tabSpans = this.blankTabScreen(); this.lineLengths = this.blankLengths(); this.wrapCols = this.blankWraps(); }
        this.revision++;
    }

    private csi(raw: string, command: string): void {
        const prefix = raw.match(/^[?><=]/)?.[0] ?? '';
        const values = raw.replace(/^[?><=]/, '').split(';').map(value => Number.parseInt(value, 10) || 0);
        const n = values[0] || 1;
        if (command === 'A') this.move(this.row - n, this.col);
        else if (command === 'B' || command === 'e') this.move(this.row + n, this.col);
        else if (command === 'C' || command === 'a') this.move(this.row, this.col + n);
        else if (command === 'D') this.move(this.row, this.col - n);
        else if (command === 'E') this.move(this.row + n, 0);
        else if (command === 'F') this.move(this.row - n, 0);
        else if (command === 'G' || command === '`') this.move(this.row, n - 1);
        else if (command === 'd') this.move(n - 1, this.col);
        else if (command === 'H' || command === 'f') this.move(n - 1, (values[1] || 1) - 1);
        else if (command === 'J') {
            const mode = values[0] ?? 0;
            if (mode === 2 || mode === 3) { this.cells = this.blankScreen(); this.tabSpans = this.blankTabScreen(); this.lineLengths = this.blankLengths(); this.wrapCols = this.blankWraps(); }
            else if (mode === 0) {
                this.cells[this.row]!.fill(' ', this.col);
                this.clearTabsInRange(this.row, this.col, this.cols);
                this.lineLengths[this.row] = Math.min(this.lineLengths[this.row]!, this.col);
                this.wrapCols[this.row] = null;
                if (this.col === 0 && this.row > 0) this.wrapCols[this.row - 1] = null;
                for (let i = this.row + 1; i < this.rows; i++) { this.cells[i] = this.blankLine(); this.tabSpans[i] = this.blankTabLine(); this.lineLengths[i] = 0; this.wrapCols[i] = null; }
            } else if (mode === 1) {
                for (let i = 0; i < this.row; i++) { this.cells[i] = this.blankLine(); this.tabSpans[i] = this.blankTabLine(); this.lineLengths[i] = 0; this.wrapCols[i] = null; }
                this.cells[this.row]!.fill(' ', 0, this.col + 1);
                this.clearTabsInRange(this.row, 0, this.col + 1);
                if (this.col + 1 >= this.lineLengths[this.row]!) this.lineLengths[this.row] = 0;
                if (this.wrapCols[this.row] !== null && this.col + 1 >= this.wrapCols[this.row]!) this.wrapCols[this.row] = null;
            }
        } else if (command === 'K') {
            const mode = values[0] ?? 0;
            const startCol = mode === 0 ? this.col : 0;
            const endCol = mode === 1 ? this.col + 1 : this.cols;
            this.cells[this.row]!.fill(' ', startCol, endCol);
            this.clearTabsInRange(this.row, startCol, endCol);
            if (mode === 0) this.lineLengths[this.row] = Math.min(this.lineLengths[this.row]!, this.col);
            else if (mode === 1 && this.col + 1 >= this.lineLengths[this.row]!) this.lineLengths[this.row] = 0;
            else if (mode === 2) this.lineLengths[this.row] = 0;
            if (mode === 0 || mode === 2) this.wrapCols[this.row] = null;
            if ((mode === 1 || mode === 2 || (mode === 0 && this.col === 0)) && this.row > 0) {
                this.wrapCols[this.row - 1] = null;
            }
        } else if (command === 'P') {
            const count = Math.min(n, this.cols - this.col);
            this.clearTabsInRange(this.row, this.col, this.col + count);
            this.cells[this.row]!.splice(this.col, count);
            while (this.cells[this.row]!.length < this.cols) this.cells[this.row]!.push(' ');
            this.tabSpans[this.row]!.splice(this.col, count);
            while (this.tabSpans[this.row]!.length < this.cols) this.tabSpans[this.row]!.push(0);
            if (this.col < this.lineLengths[this.row]!) {
                this.lineLengths[this.row] = Math.max(this.col, this.lineLengths[this.row]! - count);
            }
        } else if (command === '@') {
            const count = Math.min(n, this.cols);
            this.clearTabsInRange(this.row, this.col, this.col + 1);
            this.cells[this.row]!.splice(this.col, 0, ...Array<string>(count).fill(' '));
            this.cells[this.row]!.length = this.cols;
            this.tabSpans[this.row]!.splice(this.col, 0, ...Array<number>(count).fill(0));
            this.tabSpans[this.row]!.length = this.cols;
            if (this.col < this.lineLengths[this.row]!) {
                this.lineLengths[this.row] = Math.min(this.cols, this.lineLengths[this.row]! + count);
            }
        } else if (command === 'X') {
            const endCol = Math.min(this.cols, this.col + n);
            this.cells[this.row]!.fill(' ', this.col, endCol);
            this.clearTabsInRange(this.row, this.col, endCol);
            if (this.col + n >= this.lineLengths[this.row]!) this.lineLengths[this.row] = Math.min(this.lineLengths[this.row]!, this.col);
            if (this.wrapCols[this.row] !== null && this.col + n >= this.wrapCols[this.row]!) this.wrapCols[this.row] = null;
            if (this.col === 0 && n >= this.cols && this.row > 0) this.wrapCols[this.row - 1] = null;
        }
        else if (command === 'L' || command === 'M') {
            if (this.row < this.scrollTop || this.row > this.scrollBottom) return;
            const count = Math.min(n, this.scrollBottom - this.row + 1);
            for (let i = 0; i < count; i++) {
                if (command === 'L') {
                    this.cells.splice(this.scrollBottom, 1); this.cells.splice(this.row, 0, this.blankLine());
                    this.tabSpans.splice(this.scrollBottom, 1); this.tabSpans.splice(this.row, 0, this.blankTabLine());
                    this.lineLengths.splice(this.scrollBottom, 1); this.lineLengths.splice(this.row, 0, 0);
                    this.wrapCols.splice(this.scrollBottom, 1); this.wrapCols.splice(this.row, 0, null);
                } else {
                    this.cells.splice(this.row, 1); this.cells.splice(this.scrollBottom, 0, this.blankLine());
                    this.tabSpans.splice(this.row, 1); this.tabSpans.splice(this.scrollBottom, 0, this.blankTabLine());
                    this.lineLengths.splice(this.row, 1); this.lineLengths.splice(this.scrollBottom, 0, 0);
                    this.wrapCols.splice(this.row, 1); this.wrapCols.splice(this.scrollBottom, 0, null);
                }
            }
            if (count > 0) {
                if (this.row > 0) this.wrapCols[this.row - 1] = null;
                this.wrapCols[this.scrollBottom] = null;
            }
        } else if (command === 'S') this.scroll(n);
        else if (command === 'T') this.scroll(-n);
        else if (command === 'r' && !prefix) {
            this.scrollTop = Math.min(this.rows - 1, Math.max(0, (values[0] || 1) - 1));
            this.scrollBottom = Math.max(this.scrollTop, Math.min(this.rows - 1, (values[1] || this.rows) - 1));
            this.move(0, 0);
        } else if (command === 's') this.saved = this.cursor;
        else if (command === 'u' && !prefix) this.move(this.saved.row, this.saved.col);
        else if ((command === 'h' || command === 'l') && prefix === '?' && values.some(value => value === 1049 || value === 1047)) {
            if (command === 'h' && !this.primary) {
                this.primary = { cells: this.cells, tabSpans: this.tabSpans, lineLengths: this.lineLengths, wrapCols: this.wrapCols };
                this.saved = this.cursor;
                this.cells = this.blankScreen();
                this.tabSpans = this.blankTabScreen();
                this.lineLengths = this.blankLengths();
                this.wrapCols = this.blankWraps();
                this.move(0, 0);
            }
            if (command === 'l' && this.primary) {
                this.cells = this.primary.cells;
                this.tabSpans = this.primary.tabSpans;
                this.lineLengths = this.primary.lineLengths;
                this.wrapCols = this.primary.wrapCols;
                this.primary = null;
                this.move(this.saved.row, this.saved.col);
            }
        } else if (command === 'n' && values[0] === 6) this.responses.push(`\x1b[${this.row + 1};${this.col + 1}R`);
        else if (command === 'c') this.responses.push(prefix === '>' ? '\x1b[>0;0;0c' : '\x1b[?1;2c');
        else if (command === 'u' && prefix === '?') this.responses.push('\x1b[?0u');
    }
}

function displayWidth(text: string): number {
    if (typeof Bun !== 'undefined' && typeof Bun.stringWidth === 'function') return Bun.stringWidth(text);
    if (/\p{Mark}/u.test(text) || text === '\u200d' || text === '\ufe0f') return 0;
    const code = text.codePointAt(0)!;
    return code >= 0x1100 && (code <= 0x115f || code >= 0x2e80 && code <= 0xa4cf
        || code >= 0xac00 && code <= 0xd7a3 || code >= 0xf900 && code <= 0xfaff
        || code >= 0xfe10 && code <= 0xfe6f || code >= 0xff00 && code <= 0xff60
        || code >= 0x1f300) ? 2 : 1;
}

export type AgyNativeMode = 'default' | 'accept-edits' | 'auto' | 'plan';

export type AgyTerminalState = {
    kind: 'prompt' | 'command' | 'permission' | 'question' | 'trust' | 'login' | 'other';
    busy: boolean;
    mode: AgyNativeMode | null;
    editor: string | null;
    footer: string | null;
    lines: string[];
    /** Native hides the left footer hints while the editor contains text. */
    editing?: boolean;
    permission?: AgyTerminalPermission;
    question?: AgyTerminalQuestion;
};

export type AgyTerminalPermission = {
    target: string;
    question: string;
    options: Array<{ index: number; text: string }>;
    selected: number;
    identity: string;
};

export type AgyTerminalQuestionOption = {
    index: number;
    text: string;
    segments?: string[];
    checked: boolean;
    writeIn: boolean;
};

export type AgyTerminalQuestion = {
    index: number;
    total: number;
    prompt: string;
    promptSegments?: string[];
    multiSelect: boolean;
    options: AgyTerminalQuestionOption[];
    selected: number;
    writingIn: boolean;
    writeInText: string;
    identity: string;
};

export const MCP_CONFIRMATION_QUESTION = 'Allow calling this tool?';

const PROMPT_HINTS = /^(?:\? for (?:shortcuts|help)|(?:press )?(?:esc|escape) to (?:cancel|interrupt|stop)|press ctrl\+d again to exit|press (?:up|↑) to edit queued messages)/i;
const BUSY_PROMPT_HINTS = /^(?:(?:press )?(?:esc|escape) to (?:cancel|interrupt|stop)|press (?:up|↑) to edit queued messages)/i;

const FILE_CONFIRMATION_QUESTIONS = new Set([
    'Accept this file edit?',
    'Allow creation of this file?',
    'Allow access to this file?',
]);

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

function joinContinuation(previous: string, next: string): string {
    if (!previous) return next;
    if (!next) return previous;
    const lastChar = Array.from(previous).at(-1) ?? '';
    const firstChar = Array.from(next)[0] ?? '';
    // CJK text wraps without word spaces; inserting a space breaks matching.
    if (CJK_CHAR.test(lastChar) || CJK_CHAR.test(firstChar)) return `${previous}${next}`;
    return `${previous} ${next}`;
}

function joinWrappedParts(parts: readonly string[]): string {
    let result = '';
    for (const part of parts) {
        result = joinContinuation(result, part);
    }
    return result.trim();
}

/**
 * Match exact transcript text against explicit multi-line continuation segments
 * from the TUI. Every character and space inside a segment is matched verbatim;
 * only an explicit line-break boundary between segments may correspond to
 * no separator (hard wrap / CJK), a single space (word wrap), or actual
 * newlines with the surrounding indentation trimmed by the TUI parser.
 */
export function matchesWrappedSegments(expected: string, segments: readonly string[]): boolean {
    if (segments.length === 0) return expected.length === 0;
    if (segments.length === 1) return expected === segments[0];
    const memo = new Set<number>();
    const stride = expected.length + 1;
    const matchFrom = (segIdx: number, pos: number): boolean => {
        if (segIdx === segments.length) return pos === expected.length;
        const key = segIdx * stride + pos;
        if (memo.has(key)) return false;
        const seg = segments[segIdx]!;
        if (segIdx === 0) {
            if (!expected.startsWith(seg, pos)) { memo.add(key); return false; }
            if (matchFrom(1, pos + seg.length)) return true;
            memo.add(key);
            return false;
        }
        if (expected.startsWith(seg, pos) && matchFrom(segIdx + 1, pos + seg.length)) return true;
        if (expected[pos] === ' ' && expected.startsWith(seg, pos + 1) && matchFrom(segIdx + 1, pos + 1 + seg.length)) return true;
        const lineBreak = expected.slice(pos).match(/^[ \t]*(?:\r\n?|\n)[ \t\r\n]*/)?.[0];
        if (lineBreak && expected.startsWith(seg, pos + lineBreak.length)
            && matchFrom(segIdx + 1, pos + lineBreak.length + seg.length)) return true;
        memo.add(key);
        return false;
    };
    return matchFrom(0, 0);
}

type LocatedPermission = { permission: AgyTerminalPermission; startLine: number };
type LocatedQuestion = { question: AgyTerminalQuestion; startLine: number };

export function showsReadyPeerCatalog(lines: string[]): boolean {
    const title = lines.lastIndexOf('MCP Servers');
    if (title < 0) return false;
    const panel = lines.slice(title + 1);
    const nav = panel.findIndex(line => /^Keyboard:.*\benter Actions\s+esc Exit$/i.test(line.trim()));
    if (nav < 0 || !isTrailingDialogFooter(panel.slice(nav + 1))) return false;
    return panel.slice(0, nav).some(line => {
        const tools = /^>?\s*✓\s+hapi\s+Tools:\s*(.+)$/.exec(line.trim())?.[1]?.split(/,\s*/);
        return tools && PEER_TOOL_NAMES.every(name => tools.includes(name));
    });
}

function isTrailingDialogFooter(lines: string[]): boolean {
    if (hasPromptBox(lines)) return false;
    const nonBlank = lines.map(line => line.trimEnd()).filter(line => line.trim().length > 0 && !/^─{10,}\s*$/.test(line));
    if (nonBlank.length === 0) return true;
    if (nonBlank.length > 1) return false;
    return PROMPT_HINTS.test(nonBlank[0]!.trimStart())
        || /^\s{2,}\S/.test(nonBlank[0]!);
}

function parsePermissionBlock(
    lines: string[],
    anchorLine: number,
    target: string,
    question: string,
    first: number
): LocatedPermission | undefined {
    if (!question || !target) return;
    const tail = lines.slice(first);
    const navOffset = tail.findIndex(line => /↑\/↓.*Navigate/.test(line));
    if (navOffset < 0) return;
    // A completed permission menu left in scrollback above a live input prompt
    // or later conversation output must not mask the prompt or hold the driver out of idle.
    if (!isTrailingDialogFooter(tail.slice(navOffset + 1))) return;

    const options: AgyTerminalPermission['options'] = [];
    let selected = -1;
    for (const line of tail.slice(0, navOffset)) {
        if (/^esc to cancel/.test(line)) break;
        const match = line.match(/^\s*(>)?\s*(\d+)\. (.+)$/);
        if (match) {
            const index = Number(match[2]);
            if (match[1]) selected = index;
            options.push({ index, text: match[3]!.trimEnd() });
        } else if (line.trim() && options.length) options[options.length - 1]!.text += ` ${line.trim()}`;
    }
    if (selected < 0 || options.length < 2 || !options.some(option => /^No\b|^Cancel\b|^Deny\b/.test(option.text))) return;
    return {
        startLine: anchorLine,
        permission: {
            target,
            question,
            options,
            selected,
            identity: JSON.stringify([target, question, options]),
        },
    };
}

function readPermission(lines: string[]): LocatedPermission | undefined {
    const candidates: LocatedPermission[] = [];

    // Native MCP approvals show the server/tool directly under a ruled "MCP" title.
    const mcp = lines.lastIndexOf('MCP');
    if (mcp >= 0) {
        const first = lines.findIndex((line, index) => index > mcp && /^\s*>?\s*1\. /.test(line));
        if (first >= 0) {
            const header = lines.slice(mcp + 1, first).filter(line => line.trim());
            if (header.length === 3 && /^─{10,}\s*$/.test(header[0]!) && header[2] === MCP_CONFIRMATION_QUESTION) {
                const parsed = parsePermissionBlock(lines, mcp, header[1]!, MCP_CONFIRMATION_QUESTION, first);
                if (parsed) candidates.push(parsed);
            }
        }
    }

    let start = lines.length - 1;
    while (start >= 0 && !/^\s*Requesting permission for:\s*$/.test(lines[start]!)) start--;
    if (start >= 0) {
        const first = lines.findIndex((line, index) => index > start && /^\s*>?\s*1\. /.test(line));
        if (first >= 0) {
            const rawHeader = lines.slice(start + 1, first);
            let questionIndex = rawHeader.length - 1;
            while (questionIndex >= 0 && !rawHeader[questionIndex]!.trim()) questionIndex--;
            const question = questionIndex >= 0 ? rawHeader[questionIndex]!.trim() : undefined;
            if (question?.endsWith('?')) {
                // Remove terminal framing while preserving command indentation and internal blank lines.
                const body = rawHeader.slice(0, questionIndex);
                while (body.length > 0 && !body[body.length - 1]!.trim()) body.pop();
                while (body.length > 0 && (/^\s*Reason:\s*/i.test(body[body.length - 1]!) || /^\s*⚠️/.test(body[body.length - 1]!))) {
                    body.pop();
                    while (body.length > 0 && !body[body.length - 1]!.trim()) body.pop();
                }
                while (body.length > 0 && !body[0]!.trim()) body.shift();
                const nonBlank = body.filter(line => line.trim().length > 0);
                const minIndent = nonBlank.length > 0
                    ? Math.min(...nonBlank.map(line => line.match(/^ */)![0].length))
                    : 0;
                const targetLines = body.map((line, index) => {
                    if (line.length === 0) return '';
                    if (minIndent > 0) {
                        const leadingSpaces = line.match(/^ */)![0].length;
                        return line.slice(Math.min(minIndent, leadingSpaces));
                    }
                    if (index === 0 && body.length > 1 && line.startsWith('  ')) return line.slice(2);
                    return line;
                });
                const target = targetLines.join('\n');
                const parsed = parsePermissionBlock(lines, start, target, question, first);
                if (parsed) candidates.push(parsed);
            }
        }
    }

    // File edit / file creation previews render "Edit: <path>" or "New file: <path>"
    // plus a diff instead of "Requesting permission for:".
    let qIndex = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (FILE_CONFIRMATION_QUESTIONS.has(lines[i]!.trim())) {
            qIndex = i;
            break;
        }
    }
    if (qIndex >= 0) {
        const question = lines[qIndex]!.trim();
        const first = lines.findIndex((line, index) => index > qIndex && /^\s*>?\s*1\. /.test(line));
        if (first >= 0) {
            let target = '';
            for (let i = qIndex - 1; i >= 0; i--) {
                const headerMatch = lines[i]!.match(/^\s*(?:Edit|New file):\s+(.+?)\s*$/);
                if (headerMatch) {
                    target = headerMatch[1]!.trim();
                    break;
                }
            }
            const parsed = parsePermissionBlock(lines, qIndex, target, question, first);
            if (parsed) candidates.push(parsed);
        }
    }

    if (candidates.length === 0) return;
    candidates.sort((a, b) => b.startLine - a.startLine);
    return candidates[0];
}

function isQuestionNavHint(line: string): boolean {
    return (/↑\/↓.*Navigate/.test(line) && /\b(?:Skip|Submit|Toggle|Write-in|Next|Back)\b/.test(line))
        || (/\bSubmit\b/.test(line) && /\b(?:Back|Cancel|Skip)\b/.test(line) && /\besc\b/i.test(line));
}

function hasPromptBox(lines: string[]): boolean {
    for (let i = lines.length - 1; i >= 2; i--) {
        if (!/^─{10,}\s*$/.test(lines[i - 1]!)) continue;
        let top = i - 2;
        while (top >= 0 && !/^─{10,}\s*$/.test(lines[top]!)) top--;
        if (top >= 0 && /^>/.test(lines[top + 1] ?? '')) return true;
    }
    return false;
}

function readQuestion(lines: string[]): LocatedQuestion | undefined {
    let start = -1;
    let index = 0;
    let total = 0;
    let initialPrompt = '';
    for (let i = lines.length - 1; i >= 0; i--) {
        const match = lines[i]!.match(/^\s*Question\s+(\d+)\/(\d+):\s*(.*)$/);
        if (match) {
            start = i;
            index = Number(match[1]);
            total = Number(match[2]);
            initialPrompt = match[3]!.trim();
            break;
        }
    }
    if (start < 0 || index < 1 || total < 1 || index > total) return;

    const tail = lines.slice(start + 1);
    const firstOption = tail.findIndex(line => /^\s*[>▸❯›]?\s*1\.\s+/.test(line));
    if (firstOption < 0) return;

    // Scan backwards from the bottom so option prose mentioning "Submit"/"Back"
    // never truncates the option list before the real footer hints line.
    let navOffset = -1;
    for (let i = tail.length - 1; i > firstOption; i--) {
        if (isQuestionNavHint(tail[i]!)) {
            navOffset = i;
            break;
        }
    }
    if (navOffset < 0) return;

    // Never confuse old question output in scrollback with an active dialog
    // when a normal input prompt box or later output is rendered below it.
    // A bare status line ("esc to cancel  Model") can legitimately sit beneath an active dialog.
    const afterNav = tail.slice(navOffset + 1);
    if (!isTrailingDialogFooter(afterNav)) return;

    const body = tail.slice(0, navOffset);

    const promptParts = [
        initialPrompt,
        ...body.slice(0, firstOption).filter(line => !/^─{10,}\s*$/.test(line)).map(line => line.trim()).filter(Boolean),
    ].filter(Boolean);
    const prompt = joinWrappedParts(promptParts);

    const options: AgyTerminalQuestionOption[] = [];
    let selected = -1;
    let multiSelect = false;
    let writeInStart = -1;

    for (let i = firstOption; i < body.length; i++) {
        const line = body[i]!;
        if (/^\s*Your answer:/.test(line)) {
            writeInStart = i;
            break;
        }
        const match = line.match(/^\s*([>▸❯›])?\s*(\d+)\.\s+(.*)$/);
        if (match) {
            const optionIndex = Number(match[2]);
            if (match[1]) selected = optionIndex;
            let text = match[3]!.trim();
            let checked = false;
            const checkbox = text.match(/^\[([ xX])\]\s*(.*)$/);
            if (checkbox) {
                multiSelect = true;
                checked = checkbox[1]!.toLowerCase() === 'x';
                text = checkbox[2]!.trim();
            } else if (text.startsWith('✓ ')) {
                text = text.slice(2).trim();
            }
            options.push({ index: optionIndex, text, segments: [text], checked, writeIn: false });
        } else if (line.trim() && options.length > 0 && !/^─{10,}\s*$/.test(line)) {
            const trimmed = line.trim();
            const currentOption = options[options.length - 1]!;
            currentOption.text = joinContinuation(currentOption.text, trimmed);
            currentOption.segments = [...(currentOption.segments ?? [currentOption.text]), trimmed];
        }
    }

    if (options.length === 0 || (selected < 0 && writeInStart < 0)) return;
    const lastOption = options[options.length - 1]!;
    if (/^Write-in\b/i.test(lastOption.text) || writeInStart >= 0) {
        lastOption.writeIn = true;
    }

    let writingIn = false;
    let writeInText = '';
    if (writeInStart >= 0) {
        writingIn = true;
        const firstLine = body[writeInStart]!.replace(/^\s*Your answer:\s*/, '').trim();
        const rest = body.slice(writeInStart + 1)
            .filter(line => !/^─{10,}\s*$/.test(line))
            .map(line => line.replace(/^\s{1,4}/, '').trimEnd());
        writeInText = [firstLine, ...rest].filter(Boolean).join('\n').trim();
    }

    return {
        startLine: start,
        question: {
            index,
            total,
            prompt,
            promptSegments: promptParts,
            multiSelect,
            options,
            selected: selected >= 0 ? selected : lastOption.index,
            writingIn,
            writeInText,
            identity: JSON.stringify([index, total, promptParts, multiSelect, options.map(opt => [opt.index, opt.segments ?? [opt.text], opt.writeIn])]),
        },
    };
}

export function readAgyTerminalState(screen: AgyTerminalScreen): AgyTerminalState {
    const lines = screen.lines();
    const logical = screen.logicalLines();
    const text = lines.join('\n');
    const base = { busy: false, mode: null, editor: null, footer: null, lines };
    if (text.includes('Do you trust the contents of this project?')
        && lines.some(line => /^\s*> Yes, I trust this folder\s*$/.test(line))
        && lines.some(line => /^\s*No, exit\s*$/.test(line))) return { ...base, kind: 'trust' };
    const permission = readPermission(logical);
    const question = readQuestion(logical);
    if (permission && (!question || permission.startLine > question.startLine)) {
        return { ...base, kind: 'permission', busy: true, permission: permission.permission };
    }
    if (question) return { ...base, kind: 'question', busy: true, question: question.question };
    if (screen.alternate) return { ...base, kind: /Signing in|Select login method|not signed in/.test(text) ? 'login' : 'other' };
    // Native slash completion inserts a menu between the editor and footer.
    // Only this exact menu may confirm a command paste before Enter.
    if (lines.some(line => /↑\/↓ Navigate.*enter Select.*tab Complete/.test(line))) {
        for (let row = lines.length - 2; row >= 1; row--) {
            if (/^> \/[^\s]+/.test(lines[row]!) && /^─{10,}\s*$/.test(lines[row - 1]!) && /^─{10,}\s*$/.test(lines[row + 1] ?? '')) {
                return { ...base, kind: 'command', editor: lines[row]!.slice(2).trimEnd() };
            }
        }
    }
    for (let i = lines.length - 1; i >= 2; i--) {
        const footer = lines[i]!;
        const hints = PROMPT_HINTS.test(footer.trimStart());
        if (!hints && !/^\s{2,}\S/.test(footer)) continue;
        if (!/^─{10,}\s*$/.test(lines[i - 1]!)) continue;
        let top = i - 2;
        while (top >= 0 && !/^─{10,}\s*$/.test(lines[top]!)) top--;
        if (top < 0 || !/^>/.test(lines[top + 1] ?? '')) continue;
        const nativeMode = footer.match(/\b(accept-edits|auto|plan)\s*·/)?.[1] as AgyNativeMode | undefined;
        let editor = lines.slice(top + 1, i - 1).map((line, index) => index === 0 ? line.replace(/^> ?/, '') : line.replace(/^  /, '')).join('\n').trimEnd();
        if (!hints && (screen.cursor.row <= top || screen.cursor.row >= i - 1)) continue;
        // Mode-change hints and single-line idle placeholders/suggestions keep
        // the cursor at the empty input position (col 2) while leaving the idle
        // shortcut footer visible. The empty-compaction notice also keeps that
        // footer without restoring the VT cursor to the editor. Actual pasted
        // text hides the footer and moves the cursor, so it remains intact.
        const idleShortcutFooter = /^\? for (?:shortcuts|help)/i.test(footer.trimStart());
        if (editor === 'Nothing to compact yet.' && idleShortcutFooter) editor = '';
        else if (screen.cursor.row === top + 1 && screen.cursor.col === 2
            && (idleShortcutFooter && !editor.includes('\n')
                || /^(?:Plan|Auto|Accept[- ]edits|Default) mode:/i.test(editor)
                && /shift\s*\+\s*tab to (?:cycle|switch)/i.test(editor)
                || hints && /^(?:Type (?:a|your) message|Ask (?:me )?anything)(?:[.…]|\s*$)/i.test(editor))) editor = '';
        return { kind: 'prompt', busy: BUSY_PROMPT_HINTS.test(footer.trimStart()), mode: nativeMode ?? 'default',
            editor, ...(!hints && editor !== '' ? { editing: true } : {}),
            footer, lines };
    }
    // Footer paints can lag the editor. An empty, trailing prompt box with
    // its cursor at the input position is still an idle screen signal.
    for (let bottom = lines.length - 1; bottom >= 2; bottom--) {
        if (!/^─{10,}\s*$/.test(lines[bottom]!)) continue;
        if (lines.slice(bottom + 1).some(line => line.trim())) break;
        const top = bottom - 2;
        if (/^─{10,}\s*$/.test(lines[top]!) && /^>\s*$/.test(lines[top + 1]!)
            && screen.cursor.row === top + 1 && screen.cursor.col === 2) {
            return { ...base, kind: 'prompt', editor: '' };
        }
    }
    return { ...base, kind: /Signing in|Select login method/.test(text) ? 'login' : 'other' };
}
