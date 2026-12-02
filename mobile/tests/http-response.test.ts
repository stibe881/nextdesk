import { describe, expect, it } from "vitest";

import { isHttpResponse } from "../lib/http-response";

describe("isHttpResponse", () => {
  it("accepts responses that are not instances of the global Response", () => {
    // expo/fetch returns its own FetchResponse class.
    class FetchResponse {
      status = 422;
      clone() {
        return this;
      }
      async json() {
        return { error: { code: "sla_breach_reason_required" } };
      }
    }
    expect(isHttpResponse(new FetchResponse())).toBe(true);
    expect(isHttpResponse(new Response("{}", { status: 422 }))).toBe(true);
  });

  it("rejects everything else", () => {
    expect(isHttpResponse(undefined)).toBe(false);
    expect(isHttpResponse(new Error("network"))).toBe(false);
    expect(isHttpResponse({ status: 500 })).toBe(false);
  });
});
