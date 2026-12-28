import { api } from '../lib/api-client';
import type { CommentCreateResponse, CommentListResponse, DeleteResponse } from '../types/api';

export async function listComments(postId: string, opts: { cursor?: string; limit?: number }): Promise<CommentListResponse> {
  return api.get<CommentListResponse>(`/api/posts/${encodeURIComponent(postId)}/comments`, {
    cursor: opts.cursor,
    limit: opts.limit?.toString(),
  });
}

/** `commentId` is the caller's: the server publishes one comment per id, so a retry is safe. */
export async function createComment(postId: string, body: { commentId: string; text: string }): Promise<CommentCreateResponse> {
  return api.post<CommentCreateResponse>(`/api/posts/${encodeURIComponent(postId)}/comments`, body);
}

export async function deleteComment(postId: string, commentId: string): Promise<DeleteResponse> {
  return api.del<DeleteResponse>(`/api/posts/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}`);
}
