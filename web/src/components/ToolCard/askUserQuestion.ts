import { isObject } from '@hapi/protocol'

export type AskUserQuestionOption = {
    /** Stable option id from agent protocol (Cursor ACP); falls back to label in UI submit. */
    id?: string
    label: string
    description: string | null
}

export type AskUserQuestionQuestion = {
    /** Stable question id from agent protocol (Cursor ACP); falls back to index in UI submit. */
    id?: string
    header: string | null
    question: string
    options: AskUserQuestionOption[]
    multiSelect: boolean
    /** False when the agent's form takes no typed answer; absent (older messages) means allowed. */
    allowFreeText: boolean
}

export type AskUserQuestionQuestionInfo = {
    header: string | null
    question: string | null
}

export function isAskUserQuestionToolName(toolName: string): boolean {
    return toolName === 'AskUserQuestion'
        || toolName === 'ask_user_question'
        || toolName === 'ask_question'
        || toolName === 'CursorAskQuestion'
}

function readRawQuestionsArray(input: unknown): unknown[] | null {
    if (!isObject(input)) return null
    const rawQuestions = input.questions
    if (Array.isArray(rawQuestions)) return rawQuestions
    if (typeof rawQuestions === 'string') {
        try {
            const parsed: unknown = JSON.parse(rawQuestions)
            return Array.isArray(parsed) ? parsed : null
        } catch {
            return null
        }
    }
    return null
}

export function parseAskUserQuestionInput(input: unknown): { questions: AskUserQuestionQuestion[] } {
    const rawQuestions = readRawQuestionsArray(input)
    if (!rawQuestions) return { questions: [] }

    const questions: AskUserQuestionQuestion[] = []
    for (const raw of rawQuestions) {
        if (!isObject(raw)) continue

        const question = typeof raw.question === 'string' ? raw.question.trim() : ''
        const header = typeof raw.header === 'string' ? raw.header.trim() : ''
        const multiSelect = raw.multiSelect === true || raw.is_multi_select === true

        const rawOptions = Array.isArray(raw.options) ? raw.options : []
        const options: AskUserQuestionOption[] = []
        for (const opt of rawOptions) {
            if (typeof opt === 'string') {
                const label = opt.trim()
                if (label) options.push({ label, description: null })
                continue
            }
            if (!isObject(opt)) continue
            const label = typeof opt.label === 'string'
                ? opt.label.trim()
                : typeof opt.text === 'string'
                    ? opt.text.trim()
                    : ''
            if (!label) continue
            const description = typeof opt.description === 'string' ? opt.description.trim() : null
            options.push({ label, description })
        }

        if (!question && options.length === 0) continue

        questions.push({
            header: header.length > 0 ? header : null,
            question,
            options,
            multiSelect,
            allowFreeText: raw.allowFreeText !== false
        })
    }

    return { questions }
}

export function extractAskUserQuestionQuestionsInfo(input: unknown): AskUserQuestionQuestionInfo[] | null {
    const raw = readRawQuestionsArray(input)
    if (!raw) return null

    const questions: AskUserQuestionQuestionInfo[] = []
    for (const q of raw) {
        if (!isObject(q)) continue
        const header = typeof q.header === 'string' ? q.header.trim() : null
        const question = typeof q.question === 'string' ? q.question.trim() : null
        questions.push({
            header: header && header.length > 0 ? header : null,
            question: question && question.length > 0 ? question : null
        })
    }
    return questions
}
