// server/src/config/docker.js
// DevSync Dockerode Connection Configuration (Blueprint Section 3.1 & 9.4)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import Docker from 'dockerode';

const WINDOWS_PIPE_RE = /^(?:\/\/|\\\\)\.[\\/]pipe[\\/]/i;

export function getCandidateUnixSockets(homeDir = os.homedir()) {
  return [
    path.posix.join(homeDir, '.docker/run/docker.sock'),
    '/var/run/docker.sock',
    path.posix.join(homeDir, '.orbstack/run/docker.sock'),
    path.posix.join(homeDir, '.colima/default/docker.sock'),
    path.posix.join(homeDir, '.rd/docker.sock'),
  ];
}

export function resolveDockerConfig({
  platform = process.platform,
  dockerHost = process.env.DOCKER_HOST,
  dockerSocket = process.env.DOCKER_SOCKET,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  if (platform === 'win32') {
    if (dockerHost && /^npipe:\/\//i.test(dockerHost)) {
      return { socketPath: dockerHost.replace(/^npipe:\/\//i, '') };
    }
    return { socketPath: dockerSocket || '//./pipe/docker_engine' };
  }

  if (dockerHost) {
    const trimmed = dockerHost.trim();
    if (trimmed.startsWith('unix://')) {
      return { socketPath: trimmed.slice('unix://'.length) };
    }
    if (/^(tcp|https?):\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed.replace(/^tcp:\/\//i, 'http://'));
        return {
          host: parsed.hostname,
          port: parsed.port ? parseInt(parsed.port, 10) : 2375,
          protocol: parsed.protocol === 'https:' ? 'https' : 'http',
        };
      } catch {
        // Fall through to local socket detection
      }
    }
  }

  const cleanEnvSocket = dockerSocket ? dockerSocket.trim() : '';
  if (cleanEnvSocket && !WINDOWS_PIPE_RE.test(cleanEnvSocket) && existsSync(cleanEnvSocket)) {
    return { socketPath: cleanEnvSocket };
  }

  const candidates = getCandidateUnixSockets(homeDir);
  for (const sockPath of candidates) {
    if (existsSync(sockPath)) {
      return { socketPath: sockPath };
    }
  }

  if (cleanEnvSocket && !WINDOWS_PIPE_RE.test(cleanEnvSocket)) {
    return { socketPath: cleanEnvSocket };
  }

  return {
    socketPath: platform === 'darwin' ? candidates[0] : '/var/run/docker.sock',
  };
}

let cachedConfigKey = null;
let cachedDocker = null;

export function getActiveDockerClient() {
  const cfg = resolveDockerConfig();
  const key = JSON.stringify(cfg);
  if (!cachedDocker || cachedConfigKey !== key) {
    cachedDocker = new Docker(cfg);
    cachedConfigKey = key;
  }
  return cachedDocker;
}

export const docker = new Proxy(
  {},
  {
    get(_target, prop) {
      const client = getActiveDockerClient();
      const val = client[prop];
      return typeof val === 'function' ? val.bind(client) : val;
    },
  }
);

/**
 * Checks if Docker daemon is actively running and reachable
 */
export async function isDockerRunning() {
  try {
    await getActiveDockerClient().ping();
    return true;
  } catch {
    return false;
  }
}

export default docker;
