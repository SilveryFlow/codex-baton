// Offline smoke test: a REAL app-server loads the thread. A second REAL
// app-server can only inspect and queue. A tiny loopback SSE fixture substitutes
// for the model. No desktop, auth.json, user conversations or SSH are needed.
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Rpc, Codex } from '../src/codex.mjs';

export async function lab() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-baton-lab-')));
  const env = { CODEX_HOME: dir, BATON_HOME: join(dir, 'baton'), NO_PROXY: '127.0.0.1,localhost' };
  for (const k of ['PATH','PATHEXT','SystemRoot','WINDIR','TEMP','TMP','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','COMSPEC','BATON_CODEX']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  const requests = [];
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/v1/responses')) { res.writeHead(404).end(); return; }
    let data = '';
    for await (const chunk of req) data += chunk;
    const n = requests.push(data);
    const id = `resp_${n}`;
    const events = [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item: { id: `msg_${n}`, type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: `本地回声 ${n}` }] } },
      { type: 'response.completed', response: { id, status: 'completed' } }
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  writeFileSync(join(dir, 'config.toml'), `model_provider = "baton_fixture"
model = "gpt-5.4"
[analytics]
enabled = false
[model_providers.baton_fixture]
name = "Offline fixture"
base_url = "http://127.0.0.1:${http.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
supports_websockets = false
`);
  const owner = new Rpc({ env, cwd: dir, timeout: 20000 });
  const other = new Rpc({ env, cwd: dir, timeout: 20000 });
  const api = new Codex(other);
  async function cleanup() {
    owner.close(); other.close(); http.close(); http.closeAllConnections();
    await delay(500);
    // dir can only be the exact newly-created, random temporary directory.
    if (dirname(dir) === realpathSync(tmpdir()) && dir.startsWith(join(dirname(dir), 'codex-baton-lab-'))) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }
  try {
    await owner.init();
    const { thread } = await owner.call('thread/start', {
      cwd: dir, modelProvider: 'baton_fixture', model: 'gpt-5.4', sandbox: 'read-only', approvalPolicy: 'on-request', ephemeral: false
    });
    if (thread.modelProvider !== 'baton_fixture') throw Error('Local provider was not selected. Aborting.');
    const id = thread.id;
    const human = async text => {
      const { turn } = await owner.call('turn/start', { threadId: id, input: [{ type: 'text', text }] });
      for (let i = 0; i < 80; i++) {
        await delay(200);
        const { data } = await owner.call('thread/turns/list', { threadId: id, limit: 1, itemsView: 'full', sortDirection: 'desc' });
        if (data[0]?.id !== turn.id) continue;
        if (data[0].status === 'completed') return;
        if (data[0].status === 'failed') throw Error(`Fixture failed: ${data[0].error?.message}`);
      }
      throw Error(`Fixture timed out (${requests.length} mock requests)`);
    };
    await human('Initialize the isolated test thread.');
    await other.init();
    return { id, env, dir, owner, other, api, requests, human, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
