import { TwitterComment } from "./types";

export interface CommentJson {
  postId: string;
  url: string;
  createdAt: string;
  author: { username: string; name: string };
  content: string;
  metrics: { likesCount: number; repliesCount: number };
}

/**
 * Serialise every scraped comment, in the page order it was read in.
 *
 * Nothing is dropped here: a caller that wants the most-liked few can sort the
 * list itself. `postId` and `url` let a reply be linked, and `createdAt` lets it
 * be put back in order, which the earlier top-5 cut made impossible (x-mcp#27).
 */
export function toCommentsJson(comments: TwitterComment[]): CommentJson[] {
  return comments.map((comment) => ({
    postId: comment.commentId,
    url: comment.commentUrl,
    createdAt:
      comment.timestamp instanceof Date ? comment.timestamp.toISOString() : String(comment.timestamp),
    author: {
      username: comment.author.username,
      name: comment.author.displayName,
    },
    content: comment.content,
    metrics: {
      likesCount: comment.likesCount,
      repliesCount: comment.repliesCount,
    },
  }));
}
