import { apiClient } from './client';
import type { ApiUser, UserPreferences } from './types';

export interface UpdateProfileInput {
  name?: string;
  avatarColor?: string;
  preferences?: Partial<UserPreferences>;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

export const usersApi = {
  updateMe: (input: UpdateProfileInput, signal?: AbortSignal) =>
    apiClient.patch<{ user: ApiUser }>('/users/me', input, { signal }),

  changePassword: (input: ChangePasswordInput, signal?: AbortSignal) =>
    apiClient.patch<void>('/users/me/password', input, { signal }),

  searchUsers: (q: string, projectId: string, signal?: AbortSignal) =>
    apiClient.get<{ users: ApiUser[] }>('/users/search', {
      query: { q, projectId },
      signal,
    }),
};
