/**
 * Antwort auf eine interne Notiz: kurzer Auszug der beantworteten Notiz für
 * den Hinweis im Eingabefeld und über der Antwort in der Unterhaltung.
 */
export function noteReplyExcerpt(body: string, max = 140): string {
  const text = body
    // Bilder im Text (Markdown und HTML) und übrige Tags weglassen.
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}
