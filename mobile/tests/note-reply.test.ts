import { describe, expect, it } from "vitest";

import { noteReplyExcerpt } from "../lib/note-reply";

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
