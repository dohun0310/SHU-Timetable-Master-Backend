import type { Course, CourseCatalog } from "../../domain/schemas/catalog-schema.js";

// 직전 카탈로그보다 강좌 수가 이 비율을 넘게 줄면 수집이 중간에 빠졌다고 본다.
export const maxCatalogDropRatio = 0.5;
// 강좌가 몇 개 없는 탭이나 학과는 학기마다 쉽게 절반 아래로 줄어든다. 이 수 이상일 때만 비교한다.
export const minComparedCourseCount = 10;

export interface CatalogShrinkage {
  scope: string;
  previous: number;
  current: number;
}

function countBy(courses: Course[], key: (course: Course) => string | null): Map<string, number> {
  const counts = new Map<string, number>();
  for (const course of courses) {
    const value = key(course);
    if (value !== null) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

// 전체, 탭별, 학과별 강좌 수를 직전 카탈로그와 비교한다. 직전에 있던 탭이나 학과가 사라지면 0건으로 센다.
// 학기가 바뀌면 개설 강좌 수가 원래 크게 달라지므로, 같은 학년도와 학기의 카탈로그끼리만 비교한다.
export function findCatalogShrinkage(
  previous: CourseCatalog,
  current: CourseCatalog,
): CatalogShrinkage[] {
  if (
    previous.meta.academicYear !== current.meta.academicYear ||
    previous.meta.semester !== current.meta.semester
  ) {
    return [];
  }

  const groups: Array<[string, (course: Course) => string | null]> = [
    ["전체", () => "전체"],
    ["탭", (course) => course.source.tab],
    ["학과", (course) => course.department?.name ?? null],
  ];
  const shrinkage: CatalogShrinkage[] = [];

  for (const [label, key] of groups) {
    const before = countBy(previous.courses, key);
    const after = countBy(current.courses, key);
    for (const [name, count] of before) {
      if (count < minComparedCourseCount) continue;
      const now = after.get(name) ?? 0;
      if (now < count * (1 - maxCatalogDropRatio)) {
        shrinkage.push({
          scope: label === "전체" ? "전체" : `${label} ${name}`,
          previous: count,
          current: now,
        });
      }
    }
  }

  return shrinkage;
}

export class CatalogShrinkageError extends Error {
  constructor(readonly shrinkage: CatalogShrinkage[]) {
    super(
      `직전 카탈로그보다 강좌 수가 크게 줄었습니다: ${shrinkage
        .map((item) => `${item.scope} ${item.previous}건 → ${item.current}건`)
        .join(", ")}`,
    );
    this.name = "CatalogShrinkageError";
  }
}

export function assertCatalogNotShrunk(previous: CourseCatalog, current: CourseCatalog): void {
  const shrinkage = findCatalogShrinkage(previous, current);
  if (shrinkage.length > 0) throw new CatalogShrinkageError(shrinkage);
}
