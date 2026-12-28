package app.hapi.companion.feature.chat

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.feature.chat.composer.SessionEditText
import app.hapi.protocol.session.SessionReferences
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.Assert.*

@RunWith(AndroidJUnit4::class)
class SessionReferenceInputTest {
    @Test fun attachmentPasteKeepsReferenceChipsAndRejectsImportWhileDisabled() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            val editor = SessionEditText(instrumentation.targetContext)
            val wire = SessionReferences.markdown("Context", "session-id") + " keep this draft"
            editor.syncValue(wire)
            editor.setSelection(0, editor.text.length)
            var pastes = 0
            editor.pasteAttachments = { pastes++; true }

            assertTrue(editor.onTextContextMenuItem(android.R.id.paste))
            assertEquals(1, pastes)
            assertEquals(wire, editor.serialize())
            editor.isEnabled = false
            editor.onTextContextMenuItem(android.R.id.paste)
            assertEquals(1, pastes)
            assertEquals(wire, editor.serialize())
        }
    }

    @Test fun disabledEditorKeepsReferencesAndRejectsInputActionsDuringShareImport() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            val editor = SessionEditText(instrumentation.targetContext)
            val wire = SessionReferences.markdown("Existing", "existing-session") + " @other"
            editor.syncValue(wire)
            editor.setSelection(editor.text.length)
            editor.isEnabled = false
            editor.insert(SessionSummary("other-session", true, metadata = SessionSummaryMetadata(name = "Other", path = "/project")))
            editor.setSelection(0, editor.text.length)
            editor.onTextContextMenuItem(android.R.id.cut)
            assertEquals(wire, editor.serialize())
        }
    }

    @Test fun citationIsOneEditableAtomAndKeepsItsFullId() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            val editor = SessionEditText(instrumentation.targetContext)
            val wire = "前文 " + SessionReferences.markdown("会话 [标题]", "full-session-id") + " 后文"
            editor.syncValue(wire)
            assertEquals("前文 \uFFFC 后文", editor.text.toString())
            assertEquals(wire, editor.serialize())
            editor.text.delete(3, 4)
            assertEquals("前文  后文", editor.serialize())
            // A local selection update with an unchanged external prop must not undo typing.
            editor.syncValue(wire)
            assertEquals("前文  后文", editor.serialize())
        }
    }

    @Test fun externalMentionCaretMapsAcrossReferenceChips() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            val editor = SessionEditText(instrumentation.targetContext)
            val mention = "[会话](/sessions/session-id)"
            val prefix = "前文 $mention "
            editor.syncValue(prefix + "后文", prefix.length)
            assertEquals("前文 \uFFFC 后文", editor.text.toString())
            assertEquals("前文 \uFFFC ".length, editor.selectionStart)
            assertEquals(prefix.length to prefix.length, editor.serializedSelection())
            editor.setSelection(3, 4)
            assertEquals(3 to 3 + mention.length, editor.serializedSelection())
        }
    }

    @Test fun selectionInsertsReferenceWithoutDiscardingSurroundingText() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            val editor = SessionEditText(instrumentation.targetContext)
            editor.setSerialized("说明 @会 尾部")
            editor.setSelection(5)
            editor.insert(SessionSummary("session-id", true,
                metadata = SessionSummaryMetadata(name = "会话", path = "/project"), hasConversationContent = true))
            assertEquals("说明 [会话](/sessions/session-id)  尾部", editor.serialize())
            assertNull(editor.query())
        }
    }

    @Test fun skillCompletionMovesCaretAcrossReferenceChipsWithoutReplacingTheDraft() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            val editor = SessionEditText(instrumentation.targetContext)
            val prefix = SessionReferences.markdown("Context", "session-id") + " "
            val completed = prefix + "\$review "
            val wire = completed + "keep this suffix"
            editor.syncValue(wire)
            editor.setSelection(editor.text.length)
            var textChanges = 0
            editor.changed = { textChanges++ }

            editor.syncValue(wire, completed.length, adoptCaret = true)

            assertEquals(wire, editor.serialize())
            assertEquals(completed.length to completed.length, editor.serializedSelection())
            assertEquals(0, textChanges)
        }
    }
}
