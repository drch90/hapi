import type { Database } from 'bun:sqlite'
import { prepareCached } from './statementCache'

export type UsageEventKind = 'delta' | 'cumulative'

export type UsageEvent = {
    sessionId: string
    sourceKey: string
    /** Zero marks a durable native observation, independent of chat message epochs. */
    sourceSeq: number
    createdAt: number
    agent: string
    model: string | null
    kind: UsageEventKind
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
    lastInputTokens: number | null
    lastOutputTokens: number | null
    lastCacheReadTokens: number | null
    lastCacheCreationTokens: number | null
}

export type UsageScanState = {
    messageEpoch: number
    lastSeq: number
}

// Reindex agy summaries for cache writes and durable native request identities.
export const USAGE_SCAN_PARSER_VERSION = 3

type UsageEventRow = {
    session_id: string
    source_key: string
    source_seq: number
    created_at: number
    agent: string
    model: string | null
    kind: UsageEventKind
    input_tokens: number
    output_tokens: number
    cache_read_tokens: number
    cache_creation_tokens: number
    last_input_tokens: number | null
    last_output_tokens: number | null
    last_cache_read_tokens: number | null
    last_cache_creation_tokens: number | null
}

function toUsageEvent(row: UsageEventRow): UsageEvent {
    return {
        sessionId: row.session_id,
        sourceKey: row.source_key,
        sourceSeq: row.source_seq,
        createdAt: row.created_at,
        agent: row.agent,
        model: row.model,
        kind: row.kind,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read_tokens,
        cacheCreationTokens: row.cache_creation_tokens,
        lastInputTokens: row.last_input_tokens,
        lastOutputTokens: row.last_output_tokens,
        lastCacheReadTokens: row.last_cache_read_tokens,
        lastCacheCreationTokens: row.last_cache_creation_tokens
    }
}

function upsertUsageEvents(db: Database, events: UsageEvent[]): void {
    if (events.length > 0) {
        const statement = db.prepare(`
            INSERT INTO usage_events (
                session_id,
                source_key,
                source_seq,
                created_at,
                agent,
                model,
                kind,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                last_input_tokens,
                last_output_tokens,
                last_cache_read_tokens,
                last_cache_creation_tokens
            ) VALUES (
                @session_id,
                @source_key,
                @source_seq,
                @created_at,
                @agent,
                @model,
                @kind,
                @input_tokens,
                @output_tokens,
                @cache_read_tokens,
                @cache_creation_tokens,
                @last_input_tokens,
                @last_output_tokens,
                @last_cache_read_tokens,
                @last_cache_creation_tokens
            )
            ON CONFLICT(session_id, source_key)
            DO UPDATE SET
                source_seq = CASE WHEN usage_events.source_seq = 0 OR excluded.source_seq = 0
                    THEN 0 ELSE excluded.source_seq END,
                created_at = CASE
                    WHEN excluded.source_seq = 0 THEN excluded.created_at
                    WHEN usage_events.source_seq = 0 THEN usage_events.created_at
                    ELSE excluded.created_at END,
                agent = excluded.agent,
                model = COALESCE(excluded.model, usage_events.model),
                kind = excluded.kind,
                input_tokens = excluded.input_tokens,
                output_tokens = excluded.output_tokens,
                cache_read_tokens = excluded.cache_read_tokens,
                cache_creation_tokens = excluded.cache_creation_tokens,
                last_input_tokens = excluded.last_input_tokens,
                last_output_tokens = excluded.last_output_tokens,
                last_cache_read_tokens = excluded.last_cache_read_tokens,
                last_cache_creation_tokens = excluded.last_cache_creation_tokens
            WHERE usage_events.kind = 'delta'
        `)
        const updateCumulativeModel = db.prepare(`
            UPDATE usage_events
            SET model = ?
            WHERE session_id = ?
                AND source_key = ?
                AND kind = 'cumulative'
        `)

        for (const event of events) {
            statement.run({
                session_id: event.sessionId,
                source_key: event.sourceKey,
                source_seq: event.sourceSeq,
                created_at: event.createdAt,
                agent: event.agent,
                model: event.model,
                kind: event.kind,
                input_tokens: event.inputTokens,
                output_tokens: event.outputTokens,
                cache_read_tokens: event.cacheReadTokens,
                cache_creation_tokens: event.cacheCreationTokens,
                last_input_tokens: event.lastInputTokens,
                last_output_tokens: event.lastOutputTokens,
                last_cache_read_tokens: event.lastCacheReadTokens,
                last_cache_creation_tokens: event.lastCacheCreationTokens
            })
            if (event.kind === 'cumulative' && event.model !== null) {
                updateCumulativeModel.run(event.model, event.sessionId, event.sourceKey)
            }
        }
    }
}

export function recordUsageScan(
    db: Database,
    sessionId: string,
    messageEpoch: number,
    lastSeq: number,
    events: UsageEvent[],
    replaceEvents: boolean
): void {
    db.transaction(() => {
        if (replaceEvents) {
            db.prepare('DELETE FROM usage_events WHERE session_id = ? AND source_seq > 0').run(sessionId)
        }

        upsertUsageEvents(db, events)

        db.prepare(`
            INSERT INTO usage_scan_state (session_id, message_epoch, last_seq, parser_version)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET
                message_epoch = excluded.message_epoch,
                last_seq = CASE
                    WHEN usage_scan_state.message_epoch = excluded.message_epoch
                        AND usage_scan_state.parser_version = excluded.parser_version
                        THEN MAX(usage_scan_state.last_seq, excluded.last_seq)
                    ELSE excluded.last_seq
                END,
                parser_version = excluded.parser_version
            WHERE excluded.message_epoch >= usage_scan_state.message_epoch
                OR usage_scan_state.parser_version < excluded.parser_version
        `).run(sessionId, messageEpoch, lastSeq, USAGE_SCAN_PARSER_VERSION)
    })()
}

/** Native scans never advance or invalidate the chat-message scan cursor. */
export function recordNativeUsageEvents(db: Database, events: Omit<UsageEvent, 'sourceSeq'>[]): void {
    if (events.length === 0) return
    db.transaction(() => upsertUsageEvents(db, events.map(event => ({ ...event, sourceSeq: 0 }))))()
}

export function getUsageEvents(db: Database, sessionIds: string[]): UsageEvent[] {
    if (sessionIds.length === 0) return []

    const placeholders = sessionIds.map(() => '?').join(', ')
    const rows = db.prepare(`
        SELECT
            session_id,
            source_key,
            source_seq,
            created_at,
            agent,
            model,
            kind,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_creation_tokens,
            last_input_tokens,
            last_output_tokens,
            last_cache_read_tokens,
            last_cache_creation_tokens
        FROM usage_events
        WHERE session_id IN (${placeholders})
        ORDER BY created_at ASC, source_seq ASC
    `).all(...sessionIds) as UsageEventRow[]

    return rows.map(toUsageEvent)
}

export function getUsageEventModel(db: Database, sessionId: string, sourceKey: string): string | null {
    const row = prepareCached(db,
        'SELECT model FROM usage_events WHERE session_id = ? AND source_key = ?'
    ).get(sessionId, sourceKey) as { model: string | null } | undefined
    return row?.model ?? null
}

export function* iterateCurrentUsageEvents(db: Database, namespace: string): IterableIterator<UsageEvent> {
    // Resumed Antigravity rows may repeat one native request. Prefer the
    // original native time and retain a known model from its chat projection.
    // Rank in SQLite so the JS iterator never retains the complete history.
    const statement = db.prepare(`
        WITH current_events AS (
            SELECT usage_events.*
            FROM usage_events
            JOIN sessions ON sessions.id = usage_events.session_id
            JOIN usage_scan_state ON usage_scan_state.session_id = sessions.id
            LEFT JOIN message_epochs ON message_epochs.session_id = sessions.id
            WHERE sessions.namespace = ?
                AND usage_scan_state.parser_version = ?
                AND usage_scan_state.message_epoch = COALESCE(message_epochs.epoch, 0)
        ), ranked AS (
            SELECT *,
                ROW_NUMBER() OVER (
                    PARTITION BY agent, source_key,
                        CASE WHEN agent = 'agy' AND source_key LIKE 'agy|%' THEN NULL ELSE session_id END
                    ORDER BY (source_seq = 0) DESC, created_at, source_seq, session_id
                ) AS preference,
                FIRST_VALUE(model) OVER (
                    PARTITION BY agent, source_key,
                        CASE WHEN agent = 'agy' AND source_key LIKE 'agy|%' THEN NULL ELSE session_id END
                    ORDER BY (model IS NULL), (source_seq = 0) DESC, created_at, source_seq, session_id
                ) AS preferred_model
            FROM current_events
        )
        SELECT * FROM ranked WHERE preference = 1
        ORDER BY created_at ASC, source_seq ASC
    `)
    try {
        for (const row of statement.iterate(namespace, USAGE_SCAN_PARSER_VERSION) as Iterable<UsageEventRow & { preferred_model: string | null }>) {
            yield toUsageEvent({ ...row, model: row.model ?? row.preferred_model })
        }
    } finally {
        statement.finalize()
    }
}

export function getUsageScanStates(db: Database, sessionIds: string[]): Map<string, UsageScanState> {
    if (sessionIds.length === 0) return new Map()

    const placeholders = sessionIds.map(() => '?').join(', ')
    const rows = db.prepare(`
        SELECT session_id, message_epoch, last_seq
        FROM usage_scan_state
        WHERE session_id IN (${placeholders})
          AND parser_version = ?
    `).all(...sessionIds, USAGE_SCAN_PARSER_VERSION) as Array<{ session_id: string; message_epoch: number; last_seq: number }>

    return new Map(rows.map((row) => [row.session_id, {
        messageEpoch: row.message_epoch,
        lastSeq: row.last_seq
    }]))
}

export function transferUsageSession(db: Database, fromSessionId: string, toSessionId: string): void {
    if (fromSessionId === toSessionId) return

    db.transaction(() => {
        db.prepare(`
            INSERT OR IGNORE INTO usage_events (
                session_id,
                source_key,
                source_seq,
                created_at,
                agent,
                model,
                kind,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                last_input_tokens,
                last_output_tokens,
                last_cache_read_tokens,
                last_cache_creation_tokens
            )
            SELECT
                ?,
                source_key,
                source_seq,
                created_at,
                agent,
                model,
                kind,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                last_input_tokens,
                last_output_tokens,
                last_cache_read_tokens,
                last_cache_creation_tokens
            FROM usage_events
            WHERE session_id = ?
        `).run(toSessionId, fromSessionId)
        // Promote native observations on conflicts without changing the merge
        // policy for ordinary message-derived events.
        upsertUsageEvents(db, getUsageEvents(db, [fromSessionId])
            .filter(event => event.sourceSeq === 0)
            .map(event => ({ ...event, sessionId: toSessionId })))
        db.prepare('DELETE FROM usage_events WHERE session_id = ?').run(fromSessionId)
        db.prepare('DELETE FROM usage_scan_state WHERE session_id IN (?, ?)').run(fromSessionId, toSessionId)
    })()
}
