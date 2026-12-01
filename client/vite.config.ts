import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const rootDir = import.meta.dirname;
  const env = loadEnv(mode, rootDir, '');
  const proxyTarget = env.VITE_DEV_PROXY_TARGET || process.env.VITE_DEV_PROXY_TARGET || 'http://127.0.0.1:5000';
  const ignoreTransientSocketError = (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE' || err?.code === 'ECONNRESET' || err?.code === 'ECONNREFUSED') {
      return;
    }
    console.warn('[vite] proxy socket error:', err?.message || err);
  };
  const configureProxy: NonNullable<import('vite').ProxyOptions['configure']> = (proxy) => {
    proxy.on('error', (err, _req, res) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (res && 'writeHead' in res) {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Backend dev server unavailable', code: code || 'PROXY_ERROR' }));
        }
        return;
      }
      if (res && 'destroy' in res && typeof res.destroy === 'function') {
        res.destroy();
      }
      ignoreTransientSocketError(err as NodeJS.ErrnoException);
    });
    proxy.on('proxyReqWs', (_proxyReq, _req, socket) => {
      socket.on('error', (err) => {
        ignoreTransientSocketError(err as NodeJS.ErrnoException);
        if (!socket.destroyed) socket.destroy();
      });
    });
    proxy.on('open', (proxySocket) => {
      proxySocket.on('error', (err) => {
        ignoreTransientSocketError(err as NodeJS.ErrnoException);
        if (!proxySocket.destroyed) proxySocket.destroy();
      });
    });
  };

  const proxyConfig = {
    '/api': {
      target: proxyTarget,
      changeOrigin: true,
      configure: configureProxy,
    },
    '/socket.io': {
      target: proxyTarget,
      changeOrigin: true,
      ws: true,
      configure: configureProxy,
    },
  };

  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." still resolve in production builds.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(rootDir, 'dist');
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(rootDir, '.'),
        'monaco-editor/esm/vs/editor/editor.api.js': path.resolve(
          rootDir,
          'node_modules/monaco-editor/esm/vs/editor/editor.api.js'
        ),
      },
    },
    server: {
      allowedHosts: true,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      proxy: proxyConfig,
    },
    preview: {
      allowedHosts: true,
      proxy: proxyConfig,
    },
  };
});
