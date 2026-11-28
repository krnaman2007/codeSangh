import { apiClient } from './client';

export interface RuntimeCatalogItem {
  key: string;
  label: string;
  versions: string[];
  defaultVersion: string;
  managers: Array<'npm' | 'pip' | 'apt'>;
  languages: string[];
}

export interface EnvironmentDependency {
  manager: 'npm' | 'pip' | 'apt';
  name: string;
  version: string;
}

export interface ProjectEnvironmentConfig {
  configured: boolean;
  runtime?: string;
  runtimeVersion?: string;
  dependencies?: EnvironmentDependency[];
  envVars?: Record<string, string>;
  setupCommand?: string | null;
  runCommand?: string | null;
  executionMode?: 'environment' | 'judge0';
  status?: 'draft' | 'building' | 'ready' | 'failed';
  imageTag?: string | null;
  builtAt?: string | null;
  updatedBy?: { id?: string; name?: string };
}

export interface EnvironmentBuildLogResponse {
  status: 'none' | 'draft' | 'building' | 'ready' | 'failed';
  builtAt: string | null;
  log: string;
}

export const environmentApi = {
  getRuntimes: (signal?: AbortSignal) =>
    apiClient.get<{ runtimes: RuntimeCatalogItem[] }>('/environments/runtimes', { signal }),

  getEnvironment: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<{ environment: ProjectEnvironmentConfig }>(
      `/projects/${projectId}/environment`,
      { signal }
    ),

  saveEnvironment: (
    projectId: string,
    spec: {
      runtime: string;
      runtimeVersion: string;
      dependencies?: EnvironmentDependency[];
      envVars?: Record<string, string>;
      setupCommand?: string | null;
      runCommand?: string | null;
      executionMode?: 'environment' | 'judge0';
    }
  ) =>
    apiClient.put<{ environment: ProjectEnvironmentConfig }>(
      `/projects/${projectId}/environment`,
      spec
    ),

  rebuildEnvironment: (projectId: string) =>
    apiClient.post<{ environment: { status: string } }>(
      `/projects/${projectId}/environment/build`
    ),

  getBuildLog: (projectId: string, signal?: AbortSignal) =>
    apiClient.get<EnvironmentBuildLogResponse>(
      `/projects/${projectId}/environment/build-log`,
      { signal }
    ),

  resetEnvironment: (projectId: string) =>
    apiClient.delete<void>(`/projects/${projectId}/environment`),
};
