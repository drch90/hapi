import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiSessionClient } from '@/api/apiSession';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { isPeerToolsDisabled, PEER_TOOL_NAMES } from '@/modules/common/peerTools';

/** agy discovers .agents/mcp_config.json in each --add-dir workspace. Keep
 * the endpoint private to this HAPI session across native process restarts. */
export async function startAgyPeerMcp(client: ApiSessionClient, cwd: string) {
    if (isPeerToolsDisabled()) return null;

    const server = await startHappyServer(client, {
        enabledTools: PEER_TOOL_NAMES,
        workingDirectory: cwd,
    });
    let directory: string | undefined;
    const stop = async () => {
        try {
            server.stop();
            client.updateMetadata(metadata => metadata.hapiMcpUrl === server.url
                ? { ...metadata, hapiMcpUrl: undefined }
                : metadata);
        } finally {
            if (directory) await rm(directory, { recursive: true, force: true });
        }
    };

    try {
        directory = await mkdtemp(join(tmpdir(), 'hapi-agy-mcp-'));
        const configDir = join(directory, '.agents');
        await mkdir(configDir);
        const tools = Object.fromEntries(server.toolNames.map(name => [name, { eager: true }]));
        await writeFile(join(configDir, 'mcp_config.json'), JSON.stringify({
            mcpServers: { hapi: { serverUrl: server.url, tools } },
        }), { mode: 0o600 });
        return { directory, stop };
    } catch (error) {
        await stop();
        throw error;
    }
}
