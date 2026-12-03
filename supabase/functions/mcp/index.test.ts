import { assertEquals } from "jsr:@std/assert@1";
import { firstNameOf } from "./index.ts";

Deno.test("firstNameOf reads the first name from the display name", () => {
  assertEquals(firstNameOf("Stefan Gross"), "Stefan");
  assertEquals(firstNameOf("Gross, Stefan"), "Stefan");
  assertEquals(firstNameOf("  Mathilde  Baumeler "), "Mathilde");
  assertEquals(firstNameOf("Zoë"), "Zoë");
});

Deno.test("firstNameOf never guesses a name", () => {
  assertEquals(firstNameOf(""), null);
  assertEquals(firstNameOf("stefan@example.ch"), null);
  assertEquals(firstNameOf("1234"), null);
});
