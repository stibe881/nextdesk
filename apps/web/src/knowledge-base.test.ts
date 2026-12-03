import { describe, expect, it } from "vitest";

import { isHandbookArticle } from "./knowledge-base";

describe("isHandbookArticle", () => {
  it("recognises articles synced from the handbooks", () => {
    expect(
      isHandbookArticle({ slug: "hb-agenten-wie-ändere-ich-den-status" }),
    ).toBe(true);
    expect(
      isHandbookArticle({
        slug: "hb-mitarbeitende-wie-bewerte-ich-ein-geloestes-ticket",
      }),
    ).toBe(true);
  });

  it("leaves self-written articles out", () => {
    expect(isHandbookArticle({ slug: "vpn-im-homeoffice-1a2b3c4d" })).toBe(
      false,
    );
    expect(isHandbookArticle({ slug: "hb-tipps-1a2b3c4d" })).toBe(false);
  });
});
