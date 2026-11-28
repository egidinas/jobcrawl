// A local fake of an OpenAI-compatible chat endpoint for the LLM hook tests (row 2B.3). Binds 127.0.0.1 on port 0. Every request is kept
// (method, url, headers, body) so the tests can check what was sent. The answer comes from `answer(body, req)`: an object (sent as the
// message content, JSON), { status, body } for a raw reply, or { redirect: url }.
import { createServer } from 'node:http';

export async function fakeLlm(answer) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* kept raw */ }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, raw });
      let a;
      try { a = await answer(body, req); } catch (e) { a = { status: 500, body: String(e?.message ?? e) }; }
      if (a?.redirect) { res.writeHead(302, { location: a.redirect }); res.end(); return; }
      if (a?.status) { res.writeHead(a.status, { 'content-type': 'text/plain' }); res.end(String(a.body ?? '')); return; }
      if (a?.content != null) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: a.content } }], usage: a.usage })); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(a ?? {}) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, port, requests, close: () => new Promise((r) => server.close(r)) };
}

/** The posting text a request carried (between the untrusted markers). */
export const docOf = (body) => {
  const u = body?.messages?.find((m) => m.role === 'user')?.content ?? '';
  const m = u.match(/<<<BEGIN UNTRUSTED \w+ [0-9a-f]+>>>\n([\s\S]*)\n<<<END UNTRUSTED/);
  return m ? m[1] : '';
};
