// Short descriptions of the affected records for the confirmation dialog.

/** "A, B, C, D, E … (+3)" */
export const nameList = (names: string[], max = 5): string =>
  names.slice(0, max).join(', ') + (names.length > max ? ` … (+${names.length - max})` : '');

/** Author and beginning of a comment. */
export const commentExcerpt = (comment: { content: string; author?: { name: string } }, max = 120): string => {
  const text = comment.content.replace(/\s+/g, ' ').trim();
  const excerpt = text.length > max ? `${text.slice(0, max)}…` : text;
  return comment.author?.name ? `${comment.author.name}: ${excerpt}` : excerpt;
};
