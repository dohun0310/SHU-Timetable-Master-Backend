import { describe, expect, it } from "vitest";

import {
  assertCatalogNotShrunk,
  CatalogShrinkageError,
  findCatalogShrinkage,
} from "../../../src/application/use-cases/check-catalog-shrinkage.js";
import {
  catalogSchema,
  type Course,
  type CourseCatalog,
} from "../../../src/domain/schemas/catalog-schema.js";
import type { Semester } from "../../../src/domain/value-objects/semester.js";

let sequence = 0;

const course = (tab: string, department: string | null): Course => {
  sequence += 1;
  return {
    id: `course-${sequence}`,
    academicYear: 2026,
    semester: "SECOND",
    category: "MAJOR",
    categoryLabel: "학과/전공",
    department: department ? { id: department, name: department } : null,
    majors: [],
    areas: [],
    courseCode: `C${sequence}`,
    classNumber: "001",
    name: `강좌${sequence}`,
    professors: [],
    credits: 3,
    hours: 3,
    remote: false,
    schedule: { raw: "", parseStatus: "NO_SCHEDULE", meetings: [] },
    source: { tab, collectedAt: "2026-07-12T00:00:00.000Z" },
  };
};

const many = (count: number, tab: string, department: string | null) =>
  Array.from({ length: count }, () => course(tab, department));

const catalog = (courses: Course[], semester: Semester = "SECOND"): CourseCatalog =>
  catalogSchema.parse({
    meta: {
      academicYear: 2026,
      semester,
      generatedAt: "2026-07-12T00:00:00.000Z",
      source: "https://example.com/sap",
      courseCount: courses.length,
    },
    filters: { categories: [], departments: [], majors: [], professors: [], days: [], areas: [] },
    courses: courses.map((item) => ({ ...item, semester })),
  });

const previous = () =>
  catalog([
    ...many(40, "학과/전공", "소프트웨어학과"),
    ...many(20, "학과/전공", "간호학과"),
    ...many(30, "기초교양", null),
    ...many(5, "교직", "교직과"),
  ]);

describe("findCatalogShrinkage", () => {
  it("accepts a catalog whose counts stayed about the same", () => {
    const current = catalog([
      ...many(38, "학과/전공", "소프트웨어학과"),
      ...many(22, "학과/전공", "간호학과"),
      ...many(30, "기초교양", null),
      ...many(5, "교직", "교직과"),
    ]);

    expect(findCatalogShrinkage(previous(), current)).toEqual([]);
  });

  it("reports a department that came back empty", () => {
    const current = catalog([
      ...many(40, "학과/전공", "소프트웨어학과"),
      ...many(30, "기초교양", null),
      ...many(5, "교직", "교직과"),
    ]);

    expect(findCatalogShrinkage(previous(), current)).toEqual([
      { scope: "학과 간호학과", previous: 20, current: 0 },
    ]);
  });

  it("reports a tab that came back empty along with the total", () => {
    const current = catalog([...many(30, "기초교양", null), ...many(5, "교직", "교직과")]);

    expect(findCatalogShrinkage(previous(), current)).toEqual([
      { scope: "전체", previous: 95, current: 35 },
      { scope: "탭 학과/전공", previous: 60, current: 0 },
      { scope: "학과 소프트웨어학과", previous: 40, current: 0 },
      { scope: "학과 간호학과", previous: 20, current: 0 },
    ]);
  });

  it("allows a drop down to exactly half but not below", () => {
    const base = [...many(40, "학과/전공", "소프트웨어학과"), ...many(30, "기초교양", null)];
    const half = catalog([...base, ...many(10, "학과/전공", "간호학과")]);
    const belowHalf = catalog([...base, ...many(9, "학과/전공", "간호학과")]);

    expect(findCatalogShrinkage(previous(), half)).toEqual([]);
    expect(findCatalogShrinkage(previous(), belowHalf)).toEqual([
      { scope: "학과 간호학과", previous: 20, current: 9 },
    ]);
  });

  it("ignores a department that had only a few courses", () => {
    // 교직과는 5건뿐이라 학기마다 쉽게 달라진다.
    const current = catalog([
      ...many(40, "학과/전공", "소프트웨어학과"),
      ...many(20, "학과/전공", "간호학과"),
      ...many(30, "기초교양", null),
    ]);

    expect(findCatalogShrinkage(previous(), current)).toEqual([]);
  });

  it("does not compare catalogs of different semesters", () => {
    const current = catalog(many(10, "기초교양", null), "WINTER");

    expect(findCatalogShrinkage(previous(), current)).toEqual([]);
  });
});

describe("assertCatalogNotShrunk", () => {
  it("fails with every shrunken count in the message", () => {
    const current = catalog([
      ...many(40, "학과/전공", "소프트웨어학과"),
      ...many(30, "기초교양", null),
    ]);

    expect(() => assertCatalogNotShrunk(previous(), current)).toThrow(CatalogShrinkageError);
    expect(() => assertCatalogNotShrunk(previous(), current)).toThrow(
      "직전 카탈로그보다 강좌 수가 크게 줄었습니다: 학과 간호학과 20건 → 0건",
    );
  });

  it("passes when nothing shrank", () => {
    expect(() => assertCatalogNotShrunk(previous(), previous())).not.toThrow();
  });
});
