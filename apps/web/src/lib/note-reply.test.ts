import { describe, expect, it } from "vitest";

import { noteReplyExcerpt } from "./note-reply";

describe("noteReplyExcerpt", () => {
  it("entfernt Markup und Bilder und fasst Leerraum zusammen", () => {
    expect(
      noteReplyExcerpt(
        "<p>@Stefan Gross was\n\nmüssen wir</p> ![x](att:1) tun?",
      ),
    ).toBe("@Stefan Gross was müssen wir tun?");
  });
  it("kürzt lange Notizen mit Auslassungszeichen", () => {
    const excerpt = noteReplyExcerpt("a".repeat(200), 20);
    expect(excerpt).toHaveLength(20);
    expect(excerpt.endsWith("…")).toBe(true);
  });
});

describe("Ticketdetail übernimmt den Verweis", () => {
  it("toTicketComment behält reply_to_comment_id", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(
      new URL("../ticket-detail.tsx", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("function toTicketComment(");
    const body = source.slice(start, source.indexOf("\nfunction ", start + 10));
    expect(body).toContain("reply_to_comment_id: comment.reply_to_comment_id");
  });
});
