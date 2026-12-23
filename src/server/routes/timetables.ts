import { Router } from "express";

import type { SearchCourses } from "../../application/use-cases/search-courses.js";
import type { Course } from "../../domain/schemas/catalog-schema.js";
import {
  UnschedulableCourseError,
  type TimetableBasket,
  type TimetableGenerator,
} from "../../domain/services/timetable-generator.js";
import { noCache } from "../http/cache.js";
import { formatIssues } from "../http/course-query-schema.js";
import { HttpError } from "../http/errors.js";
import {
  generateTimetablesSchema,
  type GenerateTimetablesRequest,
} from "../http/timetable-request-schema.js";

// 같은 과목의 다른 분반을 두 바구니에 담으면 두 분반을 함께 골라 학점이 두 번 들어간다.
// 한 과목의 분반은 한 바구니에 모아 담아야 하므로, 다른 바구니에 다시 나온 과목을 짚어 거부한다.
function rejectSameCourseInBaskets(baskets: TimetableBasket[]): void {
  const owners = new Map<string, number>();
  const issues: Array<{ field: string; message: string }> = [];

  for (const [basketIndex, basket] of baskets.entries()) {
    for (const [courseIndex, course] of basket.courses.entries()) {
      const owner = owners.get(course.courseCode);
      if (owner === undefined) {
        owners.set(course.courseCode, basketIndex);
      } else if (owner !== basketIndex) {
        issues.push({
          field: `baskets.${basketIndex}.courseIds.${courseIndex}`,
          message: `같은 과목(${course.courseCode})이 다른 바구니(${baskets[owner]!.label})에도 있습니다.`,
        });
      }
    }
  }

  if (issues.length > 0) {
    throw new HttpError(400, "잘못된 시간표 생성 요청입니다.", issues);
  }
}

function resolveBaskets(
  request: GenerateTimetablesRequest,
  search: SearchCourses,
): TimetableBasket[] {
  const missing: string[] = [];

  const baskets = request.baskets.map((basket) => {
    const courses = basket.courseIds.flatMap((courseId): Course[] => {
      const course = search.findById(courseId);
      if (!course) {
        missing.push(courseId);
        return [];
      }
      return [course];
    });

    return { label: basket.label, required: basket.required, courses };
  });

  // 프론트가 어느 강좌가 사라졌는지 짚어 줄 수 있도록 ID 목록을 details에도 담는다.
  // 시간을 모르는 강좌를 거부할 때와 같은 { id } 모양이다. 이름은 카탈로그에 없으므로 담지 못한다.
  if (missing.length > 0) {
    const unknown = [...new Set(missing)];
    throw new HttpError(
      400,
      `강좌를 찾을 수 없습니다: ${unknown.join(", ")}`,
      unknown.map((id) => ({ id })),
    );
  }

  return baskets;
}

export function createTimetablesRouter(
  search: SearchCourses,
  generator: TimetableGenerator,
): Router {
  const router = Router();

  router.post("/generate", (request, response) => {
    const parsed = generateTimetablesSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "잘못된 시간표 생성 요청입니다.", formatIssues(parsed.error));
    }

    const baskets = resolveBaskets(parsed.data, search);
    rejectSameCourseInBaskets(baskets);
    const { credits, ...rest } = parsed.data.constraints ?? {};

    try {
      const result = generator.generate({
        baskets,
        constraints: { ...rest, minCredits: credits?.min, maxCredits: credits?.max },
        limit: parsed.data.limit,
      });

      noCache(response);
      response.json(result);
    } catch (error) {
      if (error instanceof UnschedulableCourseError) {
        throw new HttpError(
          400,
          error.message,
          error.courses.map((course) => ({ id: course.id, name: course.name })),
        );
      }
      throw error;
    }
  });

  return router;
}
