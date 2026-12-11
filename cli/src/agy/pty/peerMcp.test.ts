import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import * as peerMessages from '@/modules/pingPeer/pingPeer';
import { startAgyPeerMcp } from './peerMcp';

function session(id: string): ApiSessionClient {
    return { sessionId: id, updateMetadata: vi.fn() } as unknown as ApiSessionClient;
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe('Antigravity native peer MCP', () => {
    it('discovers and calls peer tools through the session workspace config', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '');
        const ping = vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({
            sessionId: 'test-peer', name: 'Peer', resumed: false, localId: 'test-ping', delivery: 'accepted',
        });
        const bridge = (await startAgyPeerMcp(session('parent'), process.cwd()))!;
        const client = new Client({ name: 'agy-test', version: '1' });
        try {
            const config = JSON.parse(await readFile(join(bridge.directory, '.agents', 'mcp_config.json'), 'utf8'));
            const { serverUrl, tools } = config.mcpServers.hapi;
            const names = ['inspect_peer', 'list_peers', 'ping_peer', 'spawn_peer'];
            expect(tools).toEqual(Object.fromEntries(names.map(name => [name, { eager: true }])));
            await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
            expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(names);
            const args = { sessionIdPrefix: 'test-peer', message: 'hello' };
            expect((await client.callTool({ name: 'ping_peer', arguments: args })).isError).toBe(false);
            expect(ping).toHaveBeenCalledWith(expect.objectContaining(args));
        } finally {
            await client.close();
            await bridge.stop();
        }
        await expect(access(bridge.directory)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('skips the session endpoint when peer tools are disabled', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', 'yes');
        const client = session('disabled');
        expect(await startAgyPeerMcp(client, process.cwd())).toBeNull();
        expect(client.updateMetadata).not.toHaveBeenCalled();
    });

    it('isolates sessions sharing a working directory and preserves a newer endpoint on cleanup', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '');
        const parent = session('first');
        const first = (await startAgyPeerMcp(parent, process.cwd()))!;
        try {
            const second = (await startAgyPeerMcp(session('second'), process.cwd()))!;
            try {
                const readServer = async (dir: string) => JSON.parse(
                    await readFile(join(dir, '.agents', 'mcp_config.json'), 'utf8')
                ).mcpServers.hapi.serverUrl;
                expect(first.directory).not.toBe(second.directory);
                expect(await readServer(first.directory)).not.toBe(await readServer(second.directory));
            } finally {
                await second.stop();
            }
            await expect(access(first.directory)).resolves.toBeUndefined();
        } finally {
            await first.stop();
        }
        const [publish, clear] = vi.mocked(parent.updateMetadata).mock.calls.map(([update]) => update);
        const metadata = { path: process.cwd(), host: 'test' };
        expect(clear!(publish!(metadata)).hapiMcpUrl).toBeUndefined();
        const newer = { ...metadata, hapiMcpUrl: 'http://127.0.0.1:99' };
        expect(clear!(newer)).toBe(newer);
    });
});
