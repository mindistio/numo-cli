import { api } from '../lib/api-client';
import type { DeleteResponse, ReplyCreateResponse, ReplyListResponse } from '../types/api';

export async function listReplies(postId: string, commentId: string, opts: { cursor?: string; limit?: number }): Promise<ReplyListResponse> {
  return api.get<ReplyListResponse>(`/api/posts/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}/replies`, {
    cursor: opts.cursor,
    limit: opts.limit?.toString(),
  });
}

/** `replyId` is the caller's: the server publishes one reply per id, so a retry is safe. */
export async function createReply(postId: string, commentId: string, body: { replyId: string; text: string }): Promise<ReplyCreateResponse> {
  return api.post<ReplyCreateResponse>(`/api/posts/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}/replies`, body);
}

export async function deleteReply(postId: string, commentId: string, replyId: string): Promise<DeleteResponse> {
  return api.del<DeleteResponse>(
    `/api/posts/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}/replies/${encodeURIComponent(replyId)}`,
  );
}
