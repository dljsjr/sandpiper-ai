import { writeFile } from 'node:fs/promises';
import {
  dispatchAndReply,
  type SocketProbeResult,
  type TattlerIpcRuntime,
  type TattlerTransport,
} from '../../extensions/tattler/tattler-ipc.js';
import {
  parseSendReplyLine,
  serializeToJsonl,
  type TattlerAgentMessageV0,
  type TattlerIdentityV0,
} from '../../extensions/tattler/tattler-protocol.js';

/** Keeps protocol dispatch in-process and uses ordinary sandbox files for endpoint watches. */
export function createTestTattlerTransport() {
  const endpoints = new Map<string, TattlerIpcRuntime>();
  const starts: string[] = [];
  const closes: string[] = [];
  const probes: string[] = [];
  const probeResults = new Map<string, SocketProbeResult>();
  const sent: Array<{ peer: TattlerIdentityV0; message: TattlerAgentMessageV0 }> = [];
  const transport: TattlerTransport = {
    async listen(path, runtime) {
      await writeFile(path, '', { flag: 'wx' });
      starts.push(path);
      endpoints.set(path, runtime);
      return {
        async close() {
          closes.push(path);
          endpoints.delete(path);
        },
      };
    },
    async probeSocket(path) {
      probes.push(path);
      return probeResults.get(path) ?? (endpoints.has(path) ? 'alive' : 'refused');
    },
    async sendAgentMessage(peer, message) {
      sent.push({ peer, message });
      const runtime = endpoints.get(peer.socketPath);
      if (!runtime) throw new Error(`Unscripted Tattler endpoint: ${peer.socketPath}`);
      const reply = dispatchAndReply(runtime, message);
      return parseSendReplyLine(message.id, serializeToJsonl(reply));
    },
  };
  return { transport, starts, closes, probes, probeResults, sent };
}
