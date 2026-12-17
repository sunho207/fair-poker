import { type Plugin, defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

/** This machine's address on the local network, so invite links opened on localhost work on phones. */
function lanAddress(): string {
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return '';
}

/**
 * GET /api/stt-token → { token }: a single-use token for ElevenLabs' live transcription, so the
 * browser can connect without ever seeing the API key. The key is read on the server from
 * ELEVENLABS_API_KEY (put it in packages/client/.env.local, which is never committed).
 */
function speechTokenEndpoint(apiKey: string | undefined): Plugin {
  return {
    name: 'speech-token-endpoint',
    configureServer(server) {
      server.middlewares.use('/api/stt-token', async (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        if (!apiKey) {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: 'no-key' }));
          return;
        }
        try {
          const r = await fetch('https://api.elevenlabs.io/v1/single-use-token/realtime_scribe', {
            method: 'POST',
            headers: { 'xi-api-key': apiKey },
          });
          const body = (await r.json().catch(() => ({}))) as { token?: string };
          if (!r.ok || !body.token) {
            res.statusCode = 502;
            res.end(JSON.stringify({ error: `elevenlabs-${r.status}` }));
            return;
          }
          res.end(JSON.stringify({ token: body.token }));
        } catch {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: 'unreachable' }));
        }
      });
    },
  };
}

/**
 * The release's Content Security Policy (spec "Content Security Policy"), as a meta tag: GitHub Pages
 * can't send headers. Scripts, styles, workers and the shuffle module only from the site itself;
 * connections only to it and the relay; nothing from anyone else. (frame-ancestors only works as a
 * header, so it isn't here.) Builds only: the dev server injects scripts of its own.
 */
function contentSecurityPolicy(relayUrl: string | undefined): Plugin {
  // The relay: its WebSocket, and its https address (ElevenLabs tokens); and ElevenLabs' transcription.
  const relay = relayUrl ? new URL(relayUrl.replace(/^ws/, 'http')).origin : '';
  const relayWs = relay.replace(/^http/, 'ws');
  const policy = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self'${relay ? ` ${relayWs} ${relay}` : ''} wss://api.elevenlabs.io`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return {
    name: 'content-security-policy',
    apply: 'build',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policy }, injectTo: 'head-prepend' }],
  };
}

/** The version in the repository's package.json, e.g. "1.0.3". */
function appVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
  return pkg.version ?? '';
}

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    // basicSsl serves the dev server over https with a self-signed certificate: browsers only
    // allow the microphone (voice commands) on https pages, or on localhost. Each browser shows a
    // one-time "not secure" warning for the certificate.
    plugins: [react(), basicSsl(), speechTokenEndpoint(env.ELEVENLABS_API_KEY), contentSecurityPolicy(env.VITE_RELAY_URL)],
    base: './',
    define: {
      'import.meta.env.VITE_LAN_HOST': JSON.stringify(command === 'serve' ? lanAddress() : ''),
      // The release version (the repository's package.json), shown in the build badge.
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion()),
    },
    build: {
      target: 'es2022',
      // The microphone tap must be a real file: the release's policy allows scripts from the site only,
      // not inlined data: URLs.
      assetsInlineLimit: (file: string) => (file.endsWith('.worklet.js') ? false : undefined),
    },
    // Listen on the local network too, so other devices at home can open the dev server.
    server: {
      host: true,
      port: 5199,
      strictPort: true,
      // Online tables: /relay goes to the local relay (`npm run dev -w @fairpoker/relay`, wrangler on
      // 8787), so phones on the network reach it through this https server too.
      proxy: {
        '/relay': {
          target: 'http://127.0.0.1:8787',
          ws: true,
          rewrite: (path) => path.replace(/^\/relay/, ''),
        },
      },
    },
    preview: { host: true },
  };
});
