import { describe, expect, it } from "vitest";
import {
  choiceLabel,
  departmentIdsForChoice,
  parseReportDepartments,
} from "./report-department-scope";

const ict = { id: "11111111-1111-4111-8111-111111111111", name: "ICT" };
const infra = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Infrastruktur",
};

describe("report department scope", () => {
  it("parses and sorts the departments", () => {
    expect(
      parseReportDepartments({
        data: { departments: [infra, { id: 1 }, ict] },
      }),
    ).toEqual([ict, infra]);
    expect(parseReportDepartments({})).toBeNull();
  });

  it("asks for one department or all together", () => {
    expect(departmentIdsForChoice([ict, infra], ict.id)).toEqual([ict.id]);
    expect(departmentIdsForChoice([ict, infra], "all")).toBeNull();
    // An unknown department never widens the scope beyond the own ones.
    expect(departmentIdsForChoice([ict], infra.id)).toBeNull();
  });

  it("labels the selection", () => {
    expect(choiceLabel([ict, infra], "all")).toBe("ICT und Infrastruktur");
    expect(choiceLabel([ict], "all")).toBe("ICT");
    expect(choiceLabel([ict, infra], infra.id)).toBe("Infrastruktur");
  });
});
