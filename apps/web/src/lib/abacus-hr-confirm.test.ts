import { describe, expect, it } from "vitest";

import {
  abacusHrTokenFromHash,
  isAbacusHrHash,
  parseAbacusHrResponse,
} from "./abacus-hr-confirm";

const token = "a".repeat(64);

describe("Bestätigung aus der HR-Mail", () => {
  it("liest den Token aus der Adresse", () => {
    expect(isAbacusHrHash(`#hr-bestaetigung=${token}`)).toBe(true);
    expect(abacusHrTokenFromHash(`#hr-bestaetigung=${token}`)).toBe(token);
    expect(abacusHrTokenFromHash("#hr-bestaetigung=abc")).toBeNull();
    expect(abacusHrTokenFromHash("#ticket-aktion=x")).toBeNull();
  });

  it("liest die Antwort der Funktion", () => {
    expect(
      parseAbacusHrResponse({
        data: { state: "open", personName: "Bisig Noah", message: "Text" },
      }),
    ).toEqual({ state: "open", personName: "Bisig Noah", message: "Text" });
    expect(parseAbacusHrResponse({ data: { state: "invalid" } })).toBeNull();
    expect(parseAbacusHrResponse(null)).toBeNull();
  });
});
