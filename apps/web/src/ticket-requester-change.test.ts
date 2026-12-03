import { describe, expect, it } from "vitest";

import { parseRequesterOptions } from "./ticket-requester-change";

describe("parseRequesterOptions", () => {
  it("reads the search result and skips incomplete rows", () => {
    expect(
      parseRequesterOptions({
        data: {
          requesters: [
            { id: "a", displayName: "Lukas Syfrig" },
            { id: "b" },
            null,
          ],
        },
      }),
    ).toEqual([{ id: "a", displayName: "Lukas Syfrig" }]);
    expect(parseRequesterOptions(null)).toEqual([]);
  });
});
