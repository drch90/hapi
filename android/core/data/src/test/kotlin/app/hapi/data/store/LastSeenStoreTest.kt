package app.hapi.data.store

import app.hapi.protocol.wire.SessionReadState
import app.hapi.protocol.wire.SessionReadStateRequest
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class LastSeenStoreTest {
    @Test fun `manual unread and list preferences persist independently per hub`() = runTest {
        val first = Files.createTempDirectory("read-a").toFile()
        val second = Files.createTempDirectory("read-b").toFile()
        try {
            val store = LastSeenStore(backgroundScope, first)
            val row = summary("s", updatedAt = 99_999).copy(contentRevision = 100)
            store.markSeen("s", 100)
            store.markUnread("s")
            store.setListPreferences("machine-a", true)
            store.flushPersistence()
            val restored = LastSeenStore(backgroundScope, first)
            assertEquals(100L, restored.lastSeenAt("s"))
            assertEquals("unread", restored.state.value.pending["s"]?.request?.type)
            assertTrue(LastSeenStore.isUnread(row, restored.state.value))
            assertEquals("machine-a", restored.state.value.machineFilter)
            assertTrue(restored.state.value.activeOnly)
            assertTrue(LastSeenStore(backgroundScope, second).state.value.pending.isEmpty())
            restored.markAllSeen(listOf(row))
            assertEquals(100L, restored.lastSeenAt("s"))
            assertFalse(LastSeenStore.isUnread(row, restored.state.value))
            assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 101), restored.state.value))
        } finally { first.deleteRecursively(); second.deleteRecursively() }
    }

    @Test
    fun `observed revisions and outbox persist together and are scoped`() = runTest {
        val dir = Files.createTempDirectory("read-state").toFile()
        val store = LastSeenStore(backgroundScope, dir, "alice")
        store.markSeen("s1", 7)
        store.markSeen("s1", 3)
        store.flushPersistence()
        val cold = LastSeenStore(backgroundScope, dir, "alice")
        assertEquals(7, cold.lastSeenAt("s1"))
        assertEquals(7, cold.state.value.pending["s1"]?.request?.readRevision)
        assertEquals(0, LastSeenStore(backgroundScope, dir, "bob").lastSeenAt("s1"))
        assertEquals(0, LastSeenStore(backgroundScope, Files.createTempDirectory("hub-b").toFile(), "alice").lastSeenAt("s1"))
    }

    @Test
    fun `mark all read follows an in flight manual unread without losing the newer intent`() = runTest {
        val store = LastSeenStore(backgroundScope)
        val requests = Channel<SessionReadStateRequest>(Channel.UNLIMITED)
        val unread = CompletableDeferred<Unit>()
        store.configure("default") { _, request ->
            requests.send(request)
            if (request.type == "unread") {
                unread.await()
                SessionReadState(0, true, 2)
            } else SessionReadState(request.readRevision!!, false, 3)
        }
        val row = summary("s").copy(contentRevision = 3, readState = SessionReadState(version = 1))
        store.markUnread("s", row.readState)
        assertEquals(SessionReadStateRequest("unread", expectedVersion = 1), requests.receive())
        store.markAllSeen(listOf(row))
        assertFalse(LastSeenStore.isUnread(row, store.state.value))
        unread.complete(Unit)
        assertEquals(SessionReadStateRequest("read", readRevision = 3, expectedVersion = 2), requests.receive())
        store.state.first { it.pending.isEmpty() }
        assertFalse(LastSeenStore.isUnread(row, store.state.value))
    }

    @Test
    fun `manual unread follows an in flight read without being acknowledged away`() = runTest {
        val store = LastSeenStore(backgroundScope)
        val requests = Channel<SessionReadStateRequest>(Channel.UNLIMITED)
        val read = CompletableDeferred<Unit>()
        store.configure("default") { _, request ->
            requests.send(request)
            if (request.type == "read") {
                read.await()
                SessionReadState(3, false, 2)
            } else SessionReadState(3, true, 3)
        }
        val row = summary("s").copy(contentRevision = 3, readState = SessionReadState(version = 1))
        store.markSeen("s", 3, row.readState)
        assertEquals(SessionReadStateRequest("read", readRevision = 3, expectedVersion = 1), requests.receive())
        store.markUnread("s", row.readState)
        assertTrue(LastSeenStore.isUnread(row, store.state.value))
        read.complete(Unit)
        assertEquals(SessionReadStateRequest("unread", expectedVersion = 2), requests.receive())
        store.state.first { it.pending.isEmpty() }
        assertTrue(LastSeenStore.isUnread(row, store.state.value))
    }

    @Test
    fun `mark all read uses the observed content revision and newest known manual state`() = runTest {
        val store = LastSeenStore(backgroundScope)
        store.configure("default") { _, _ -> SessionReadState(0, true, 2) }
        store.markUnread("s", SessionReadState(version = 1))
        store.state.first { it.pending.isEmpty() }
        store.setForeground(false)
        store.markAllSeen(listOf(summary("s", updatedAt = 99_999).copy(contentRevision = 3)))
        assertEquals(SessionReadStateRequest("read", readRevision = 3, expectedVersion = 2), store.state.value.pending["s"]?.request)
    }

    @Test
    fun `unread ignores metadata and includes running output`() = runTest {
        val store = LastSeenStore(backgroundScope)
        val row = summary("s1", updatedAt = 999_999)
        assertFalse(LastSeenStore.isUnread(row, store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2), store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2, active = true, thinking = true), store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2, active = false, thinking = true), store.state.value))
        store.markSeen("s1", 1)
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2), store.state.value))
        assertFalse(LastSeenStore.isUnread(row.copy(contentRevision = 2, readState = SessionReadState(2, false, 1)), store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2, readState = SessionReadState(2, true, 2)), store.state.value))
    }

    @Test
    fun `stale read cannot erase newer manual unread`() = runTest {
        val store = LastSeenStore(backgroundScope)
        store.markSeen("s1", 4, SessionReadState(version = 1))
        val row = summary("s1").copy(contentRevision = 4, readState = SessionReadState(4, true, 2))
        assertTrue(LastSeenStore.isUnread(row, store.state.value))
        store.markSeen("s1", 4, row.readState)
        assertFalse(LastSeenStore.isUnread(row, store.state.value))
    }

    @Test
    fun `old acknowledgement cannot delete a newer queued read`() = runTest {
        val store = LastSeenStore(backgroundScope)
        val revisions = Channel<Long>(Channel.UNLIMITED)
        val first = CompletableDeferred<Unit>()
        store.configure("default") { _, request ->
            val revision = request.readRevision!!
            revisions.send(revision)
            if (request.readRevision == 3L) first.await()
            SessionReadState(revision, false, revision)
        }
        store.markSeen("s1", 3)
        assertEquals(3, revisions.receive())
        store.markSeen("s1", 4)
        first.complete(Unit)
        assertEquals(4, revisions.receive())
        store.state.first { it.pending.isEmpty() }
        assertEquals(4, store.state.value.server["s1"]?.readRevision)
    }

    @Test
    fun `persistence failure does not claim read`() = runTest {
        val file = Files.createTempFile("read-state", ".json").toFile()
        val store = LastSeenStore(backgroundScope, file)
        assertTrue(runCatching { store.markSeen("s1", 3) }.isFailure)
        assertEquals(0, store.lastSeenAt("s1"))
        assertTrue(store.state.value.pending.isEmpty())
    }

    @Test
    fun `read-state PUT is immediate on first mark and throttled to 5s thereafter with coalescing`() = runTest {
        val sent = mutableListOf<Pair<String, Long>>()
        val store = LastSeenStore(backgroundScope)
        store.configure("default") { id, req ->
            val rev = req.readRevision ?: 0L
            sent += id to rev
            SessionReadState(rev, false, rev)
        }

        // First markSeen goes out immediately (0ms).
        store.markSeen("s1", 1)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        // Rapid streaming revisions within 5s must coalesce and NOT fire yet.
        advanceTimeBy(1_000)
        store.markSeen("s1", 2)
        store.markSeen("s1", 3)
        store.markSeen("s1", 4)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent, "subsequent reads within 5s must be throttled")

        // Still throttled at 4,999ms.
        advanceTimeBy(3_999)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        // At 5,000ms, ONE coalesced PUT fires with the latest revision (4).
        advanceTimeBy(1)
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 4L), sent)
    }

    @Test
    fun `flush on leaving session and backgrounding sends coalesced read-state immediately`() = runTest {
        val sent = mutableListOf<Pair<String, Long>>()
        val store = LastSeenStore(backgroundScope)
        store.configure("default") { id, req ->
            val rev = req.readRevision ?: 0L
            sent += id to rev
            SessionReadState(rev, false, rev)
        }

        store.markSeen("s1", 1)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        // Throttled update for s1 -> leaving session calls flush("s1") -> sent immediately.
        store.markSeen("s1", 5)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        store.flush("s1")
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 5L), sent)

        // Another throttled update -> backgrounding via setForeground(false) flushes immediately.
        store.markSeen("s1", 9)
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 5L), sent)

        store.setForeground(false)
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 5L, "s1" to 9L), sent)
    }

    @Test
    fun `debounced local persistence collapses 20 streaming markSeen frames into 1 disk write`() = runTest {
        val dir = Files.createTempDirectory("read-state-debounce").toFile()
        val store = LastSeenStore(backgroundScope, dir, "default")
        for (rev in 1L..20L) {
            store.markSeen("s1", rev)
        }
        runCurrent()
        assertEquals(0, store.diskWriteCount, "rapid marks should wait for the 500ms debounce window")

        advanceTimeBy(500)
        runCurrent()
        // Wait for the Dispatchers.IO write launched by the 500ms debounce timer to complete
        // without relying on a manual flushPersistence() to salvage a self-cancelled timer.
        val deadline = System.nanoTime() + 5_000_000_000L
        while (store.diskWriteCount == 0 && System.nanoTime() < deadline) {
            Thread.sleep(10)
        }
        assertEquals(1, store.diskWriteCount, "20 rapid streaming marks must collapse into 1 atomic disk write")
        val reloaded = LastSeenStore(backgroundScope, dir, "default")
        assertEquals(20L, reloaded.lastSeenAt("s1"))
    }
}
