package app.hapi.companion.feature.chat.blocks

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PermissionActionViewsTest {
    @Test
    fun agyOffersSessionApprovalForFileChanges() {
        for (tool in listOf("Edit", "MultiEdit", "Write")) {
            assertTrue(canAllowToolForSession("agy", tool))
            assertFalse(canAllowToolForSession("claude", tool))
            assertFalse(canAllowToolForSession("pi", tool))
            assertTrue(canAllowToolForSession("codex", tool))
        }
        assertFalse(canAllowToolForSession("agy", "ExitPlanMode"))
        assertFalse(canAllowToolForSession("agy", "NotebookEdit"))
        assertTrue(canAllowToolForSession("agy", "Bash"))
    }
}
