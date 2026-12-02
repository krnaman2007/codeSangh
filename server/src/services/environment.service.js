// server/src/services/environment.service.js
// DevSync Shared Development Environments Service (Endpoints #56-#60 - Mastermind M3)

import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { RUNTIMES, isValidRuntimeKey, isValidRuntimeVersion } from '../constants/runtimes.js';
import { docker, isDockerRunning } from '../config/docker.js';
import {
  getProjectEnvironmentRecord,
  upsertProjectEnvironmentRecord,
  updateEnvironmentBuildState,
  appendEnvironmentBuildLog,
  deleteProjectEnvironmentRecord,
} from '../repositories/environment.repo.js';
import ApiError from '../utils/ApiError.js';

const MAX_BUILD_LOG_BYTES = 200 * 1024;

const defaultRepo = {
  get: getProjectEnvironmentRecord,
  upsert: upsertProjectEnvironmentRecord,
  updateBuildState: updateEnvironmentBuildState,
  appendBuildLog: appendEnvironmentBuildLog,
  delete: deleteProjectEnvironmentRecord,
};

let activeRepo = defaultRepo;

export function setEnvironmentRepository(repo) {
  activeRepo = repo || defaultRepo;
}

/**
 * Creates in-memory POSIX ustar tar archive for Dockerfile
 */
function createSingleFileTar(fileName, content) {
  const contentBuf = Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512);
  header.write(fileName, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'utf8');
  header.write('0000000\0', 108, 8, 'utf8');
  header.write('0000000\0', 116, 8, 'utf8');
  const sizeOctal = contentBuf.length.toString(8).padStart(11, '0') + ' ';
  header.write(sizeOctal, 124, 12, 'utf8');
  const mtimeOctal = Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + ' ';
  header.write(mtimeOctal, 136, 12, 'utf8');
  header.fill(32, 148, 156);
  header.write('0', 156, 1, 'utf8');
  header.write('ustar\0', 257, 6, 'utf8');
  header.write('00', 263, 2, 'utf8');
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  const checksumOctal = checksum.toString(8).padStart(6, '0') + '\0 ';
  header.write(checksumOctal, 148, 8, 'utf8');
  const paddingLen = (512 - (contentBuf.length % 512)) % 512;
  const padding = Buffer.alloc(paddingLen);
  const endBlocks = Buffer.alloc(1024);
  return Buffer.concat([header, contentBuf, padding, endBlocks]);
}

/**
 * Asynchronously performs real Docker build pipeline (Blueprint Section 9.4)
 */
async function executeDockerBuild({ projectId, imageTag, dockerfile, configHash }) {
  const emitStatus = (payload) => {
    if (global.io) {
      global.io.to(`project:${projectId}`).emit('environment:status', { projectId, ...payload });
    }
  };

  try {
    const dockerAvailable = await isDockerRunning();
    if (!dockerAvailable) {
      const current = await activeRepo.get(projectId);
      if (current.configured && current.configHash === configHash) {
        const nextLog =
          (current.buildLog || '') +
          '\n[Build failed] DOCKER_UNAVAILABLE: Docker daemon is unavailable or unreachable.\n';
        await activeRepo.updateBuildState(projectId, {
          status: 'failed',
          builtAt: null,
          buildLog: nextLog,
        });
        emitStatus({ status: 'failed', logTail: 'DOCKER_UNAVAILABLE: Docker daemon is unavailable.' });
      }
      return;
    }

    const tarBuf = createSingleFileTar('Dockerfile', dockerfile);
    const stream = Readable.from(tarBuf);
    const buildStream = await docker.buildImage(stream, { t: imageTag });

    await new Promise((resolve, reject) => {
      docker.modem.followProgress(
        buildStream,
        (err, output) => {
          if (err) return reject(err);
          resolve(output);
        },
        async (event) => {
          if (event && event.stream) {
            try {
              await activeRepo.appendBuildLog(projectId, event.stream);
              emitStatus({ status: 'building', logTail: event.stream });
            } catch {
              // Ignore non-fatal log chunk failure
            }
          }
        }
      );
    });

    const current = await activeRepo.get(projectId);
    if (current.configured && current.configHash === configHash) {
      const nextLog =
        (current.buildLog || '') + `\n[Build finished] Status: ready. Tagged: ${imageTag}\n`;
      await activeRepo.updateBuildState(projectId, {
        status: 'ready',
        builtAt: new Date(),
        buildLog: nextLog,
      });
      emitStatus({ status: 'ready', imageTag });
    }
  } catch (err) {
    const current = await activeRepo.get(projectId);
    if (current && current.configured) {
      const nextLog = (current.buildLog || '') + `\n[Build error] ${err.message}\n`;
      await activeRepo.updateBuildState(projectId, {
        status: 'failed',
        builtAt: null,
        buildLog: nextLog,
      });
      emitStatus({ status: 'failed', logTail: err.message });
    }
  }
}

/**
 * Normalises spec and computes SHA-256 configuration hash (Blueprint Section 9.4)
 */
export function computeConfigHash(spec) {
  const normalized = {
    runtime: spec.runtime,
    runtimeVersion: spec.runtimeVersion,
    dependencies: (spec.dependencies || [])
      .map((d) => ({
        manager: d.manager,
        name: d.name.trim(),
        version: d.version.trim(),
      }))
      .sort((a, b) => (a.manager + a.name).localeCompare(b.manager + b.name)),
    envVars: Object.keys(spec.envVars || {})
      .sort()
      .reduce((acc, k) => {
        acc[k] = String(spec.envVars[k]).trim();
        return acc;
      }, {}),
    setupCommand: spec.setupCommand ? spec.setupCommand.trim() : null,
    runCommand: spec.runCommand ? spec.runCommand.trim() : null,
    executionMode: spec.executionMode || 'environment',
  };

  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Assembles Dockerfile from validated spec fields (Blueprint Section 9.4 & Page 41)
 */
export function dockerfileFor(spec) {
  const runtimeConfig = RUNTIMES[spec.runtime];
  const base = runtimeConfig.image(spec.runtimeVersion);
  const lines = [`FROM ${base}`, 'RUN useradd -m -u 1000 dev', 'WORKDIR /workspace'];

  const apt = (spec.dependencies || []).filter((d) => d.manager === 'apt');
  if (apt.length) {
    lines.push(
      'RUN apt-get update && apt-get install -y --no-install-recommends ' +
      apt.map((d) => `${d.name}=${d.version}`).join(' ') +
      ' && rm -rf /var/lib/apt/lists/*'
    );
  }

  const npm = (spec.dependencies || []).filter((d) => d.manager === 'npm');
  if (npm.length) {
    lines.push('RUN npm install -g ' + npm.map((d) => `${d.name}@${d.version}`).join(' '));
  }

  const pip = (spec.dependencies || []).filter((d) => d.manager === 'pip');
  if (pip.length) {
    lines.push('RUN pip install --no-cache-dir ' + pip.map((d) => `${d.name}==${d.version}`).join(' '));
  }

  if (spec.envVars && Object.keys(spec.envVars).length > 0) {
    for (const [k, v] of Object.entries(spec.envVars)) {
      lines.push(`ENV ${k}=${JSON.stringify(v)}`);
    }
  }

  if (spec.setupCommand) {
    lines.push(`RUN ${spec.setupCommand}`);
  }

  // Install language DAP debugger support so M1 Collaborative Debugging works in custom M3 images
  if (spec.runtime === 'python') {
    lines.push('RUN pip install --no-cache-dir debugpy');
  } else if (spec.runtime === 'cpp') {
    lines.push(
      'RUN apt-get update && apt-get install -y --no-install-recommends gdb && rm -rf /var/lib/apt/lists/*'
    );
  } else if (spec.runtime === 'node') {
    lines.push(
      'RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* && mkdir -p /opt/devsync/dap/js-debug && curl -fsSL https://github.com/microsoft/vscode-js-debug/releases/download/v1.96.0/js-debug-dap-v1.96.0.tar.gz | tar -xz -C /opt/devsync/dap/js-debug --strip-components=1'
    );
  } else if (spec.runtime === 'java') {
    lines.push(
      'RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* && mkdir -p /opt/devsync/dap && curl -fsSL -o /opt/devsync/dap/java-debug.jar https://repo1.maven.org/maven2/com/microsoft/java/com.microsoft.java.debug.core/0.53.1/com.microsoft.java.debug.core-0.53.1.jar'
    );
  }

  lines.push('USER dev');
  return lines.join('\n');
}

/**
 * Retrieves environment configuration and status for a project (Endpoint #56 - Mastermind M3)
 */
export async function getProjectEnvironment(projectId) {
  const data = await activeRepo.get(projectId);
  if (!data || !data.configured) {
    return { configured: false };
  }
  return {
    ...data,
    dockerfile: dockerfileFor(data),
  };
}

/**
 * Saves and triggers build for project environment (Endpoint #57 - Mastermind M3)
 */
export async function saveProjectEnvironment({ projectId, spec, user }) {
  if (!isValidRuntimeKey(spec.runtime)) {
    throw new ApiError(400, 'RUNTIME_NOT_SUPPORTED', `Runtime '${spec.runtime}' is not supported in the catalogue`);
  }

  if (!isValidRuntimeVersion(spec.runtime, spec.runtimeVersion)) {
    throw new ApiError(
      400,
      'RUNTIME_NOT_SUPPORTED',
      `Version '${spec.runtimeVersion}' is not supported for runtime '${spec.runtime}'`
    );
  }

  const allowedManagers = RUNTIMES[spec.runtime]?.managers || [];
  for (const dep of spec.dependencies || []) {
    if (!allowedManagers.includes(dep.manager)) {
      throw new ApiError(
        422,
        'VALIDATION_ERROR',
        `Package manager '${dep.manager}' is not supported for ${spec.runtime}`
      );
    }
  }

  const existing = await activeRepo.get(projectId);
  if (existing.configured && existing.status === 'building') {
    throw new ApiError(409, 'ENVIRONMENT_BUILDING', 'An environment build is already in progress for this project');
  }

  const configHash = computeConfigHash(spec);
  const projShortId = projectId.replace(/-/g, '').slice(0, 8);
  const hashShort = configHash.slice(0, 12);
  const imageTag = `devsync/proj-${projShortId}:${hashShort}`;

  if (existing.configured && existing.configHash === configHash && existing.status === 'ready') {
    return {
      ...existing,
      dockerfile: dockerfileFor(existing),
    };
  }

  const dockerfile = dockerfileFor(spec);
  const buildLog = `[Build started] Generating environment image ${imageTag}...\n`;

  const saved = await activeRepo.upsert({
    projectId,
    runtime: spec.runtime,
    runtimeVersion: spec.runtimeVersion,
    dependencies: spec.dependencies || [],
    envVars: spec.envVars || {},
    setupCommand: spec.setupCommand || null,
    runCommand: spec.runCommand || null,
    executionMode: spec.executionMode || 'environment',
    configHash,
    imageTag,
    status: 'building',
    buildLog,
    builtAt: null,
    updatedById: user?.id || null,
    updatedByName: user?.name || 'DevSync Developer',
  });

  executeDockerBuild({ projectId, imageTag, dockerfile, configHash }).catch(() => { });

  return {
    ...saved,
    dockerfile,
  };
}

/**
 * Force rebuild with the stored configuration (Endpoint #58 - Mastermind M3)
 */
export async function rebuildProjectEnvironment({ projectId, user, skipDockerCheck = false }) {
  const current = await activeRepo.get(projectId);
  if (!current || !current.configured) {
    throw new ApiError(404, 'NOT_FOUND', 'Environment is not configured for this project');
  }

  if (current.status === 'building') {
    throw new ApiError(409, 'ENVIRONMENT_BUILDING', 'An environment build is already in progress for this project');
  }

  if (!skipDockerCheck) {
    const dockerAvailable = await isDockerRunning();
    if (!dockerAvailable) {
      throw new ApiError(503, 'DOCKER_UNAVAILABLE', 'Docker daemon is unavailable or unreachable');
    }
  }

  const dockerfile = dockerfileFor(current);
  const buildLog = `[Force rebuild started] Rebuilding environment image ${current.imageTag}...\n`;

  await activeRepo.updateBuildState(projectId, {
    status: 'building',
    builtAt: null,
    buildLog,
    updatedById: user?.id || null,
    updatedByName: user?.name || 'DevSync Developer',
  });

  executeDockerBuild({
    projectId,
    imageTag: current.imageTag,
    dockerfile,
    configHash: current.configHash,
  }).catch(() => { });

  return { status: 'building' };
}

/**
 * Retrieves the last build output for the build-log drawer (Endpoint #59 - Mastermind M3)
 */
export async function getProjectBuildLog(projectId) {
  const env = await activeRepo.get(projectId);

  if (!env || !env.configured) {
    return {
      status: 'none',
      builtAt: null,
      log: '',
    };
  }

  const logContent = env.buildLog || '';
  const cappedLog =
    logContent.length > MAX_BUILD_LOG_BYTES
      ? logContent.slice(logContent.length - MAX_BUILD_LOG_BYTES)
      : logContent;

  return {
    status: env.status || 'none',
    builtAt: env.builtAt || null,
    log: cappedLog,
  };
}

/**
 * Resets project environment to default Judge0 mode (Endpoint #60 - Mastermind M3)
 */
export async function resetProjectEnvironment({ projectId }) {
  const current = await activeRepo.get(projectId);

  if (current && current.configured) {
    const dockerAvailable = await isDockerRunning();
    if (dockerAvailable) {
      try {
        const container = docker.getContainer(`devsync-${projectId}`);
        await container.stop().catch(() => { });
        await container.remove({ force: true }).catch(() => { });
      } catch {
        // Ignore container cleanup errors
      }

      if (current.imageTag) {
        try {
          const img = docker.getImage(current.imageTag);
          await img.remove({ force: true }).catch(() => { });
        } catch {
          // Ignore image cleanup errors
        }
      }
    }

    await activeRepo.delete(projectId);
  }

  if (global.io) {
    global.io.to(`project:${projectId}`).emit('environment:status', {
      projectId,
      status: 'none',
    });
  }

  return true;
}
