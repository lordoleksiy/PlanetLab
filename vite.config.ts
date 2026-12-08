import { defineConfig, type Plugin, type ViteDevServer } from 'vite';

/**
 * POST /api/planet: the Prompt -> Planet endpoint (server/planetAgent.ts). Dev server only: the static build
 * has no server, so the prompt panel there reports that it is unavailable.
 */
function planetApi(): Plugin {
  return {
    name: 'tiny-planet-api',
    configureServer(server: ViteDevServer) {
      server.middlewares.use('/api/planet', (req, res) => {
        const send = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        };
        if (req.method !== 'POST') return send(405, { error: 'POST only' });
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', async () => {
          try {
            const body = JSON.parse(raw);
            if (typeof body?.prompt !== 'string' || !body.prompt.trim() || typeof body.spec !== 'object') return send(400, { error: 'need prompt and spec' });
            const mod = (await server.ssrLoadModule('/server/planetAgent.ts')) as typeof import('./server/planetAgent');
            send(200, await mod.planetAgent({ prompt: body.prompt.slice(0, 2000), spec: body.spec, history: Array.isArray(body.history) ? body.history : [], player: body.player }));
          } catch (e) {
            const err = e as { status?: number; message?: string };
            console.error('[api/planet]', e);
            send(502, { error: err.status === 401 || (!err.status && /authentication/i.test(err.message ?? '')) ? 'No Anthropic credentials: run `ant auth login` or set ANTHROPIC_API_KEY, then restart pnpm dev.' : String(err.message ?? e) });
          }
        });
      });
    },
  };
}

export default defineConfig({
  // relative asset URLs, so dist/ works from any static host or sub-path
  base: './',
  plugins: [planetApi()],
  // three is plain ESM: skip dep pre-bundling so several dev servers (parallel
  // screenshot runs) never race on node_modules/.vite.
  optimizeDeps: { noDiscovery: true, include: [] },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  server: { host: '127.0.0.1' },
});
