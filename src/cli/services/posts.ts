import { api } from '../lib/api-client';
import type { ApiPost, DeleteResponse, PostCreateResponse, PostListResponse } from '../types/api';

export async function listPosts(opts: { cursor?: string; limit?: number }): Promise<PostListResponse> {
  return api.get<PostListResponse>('/api/posts', {
    cursor: opts.cursor,
    limit: opts.limit?.toString(),
  });
}

export async function getPost(id: string): Promise<ApiPost> {
  return api.get<ApiPost>(`/api/posts/${encodeURIComponent(id)}`);
}

export async function createPost(body: { title: string; body: string; tag: string }): Promise<PostCreateResponse> {
  // No key makes a repeat recognisable, so a lost answer must not become a second post.
  return api.post<PostCreateResponse>('/api/posts', body, { retries: 0 });
}

export async function deletePost(id: string): Promise<DeleteResponse> {
  return api.del<DeleteResponse>(`/api/posts/${encodeURIComponent(id)}`);
}
