import { describe, expect, it } from "vitest";

import { GenerateCourseCatalog } from "../../../src/application/use-cases/generate-course-catalog.js";
import { DefaultCourseIdGenerator } from "../../../src/domain/services/course-id-generator.js";
import { KoreanPeriodScheduleParser } from "../../../src/domain/services/schedule-parser.js";
import type { RawCourse } from "../../../src/application/ports/course-source.js";

const rawCourse = (overrides: Partial<RawCourse> = {}): RawCourse => ({
  category: "MAJOR",
  tab: "학과/전공",
  areas: [],
  lectureType: "",
  passFail: false,
  courseCode: "SW1001",
  professors: ["홍길동"],
  majorNames: ["소프트웨어학과"],
  classTime: "월 1교시 09:00-09:50 (은혜관-2220-강의실)월 2교시 10:00-10:50 (은혜관-2220-강의실)",
  requirement: "전필",
  qualification: "",
  courseName: "소프트웨어개론",
  departmentName: "소프트웨어학과",
  capacity: 30,
  classNumber: "001",
  credits: 3,
  theoryHours: 3,
  practiceHours: 0,
  hours: 3,
  ...overrides,
});

describe("GenerateCourseCatalog", () => {
  it("maps raw courses and creates all filter groups", () => {
    const catalog = new GenerateCourseCatalog({
      idGenerator: new DefaultCourseIdGenerator(),
      scheduleParser: new KoreanPeriodScheduleParser(),
      now: () => new Date("2026-07-12T00:00:00.000Z"),
    }).execute({
      academicYear: 2026,
      semester: "SECOND",
      sourceUrl: "https://example.com/sap",
      rawCourses: [rawCourse(), rawCourse({ courseCode: "SW1002", classNumber: "002" })],
    });

    expect(catalog.meta).toMatchObject({ courseCount: 2, generatedAt: "2026-07-12T00:00:00.000Z" });
    expect(catalog.courses[0]).toMatchObject({
      id: "2026-second-sw1001-001-소프트웨어학과",
      categoryLabel: "학과/전공",
      schedule: { parseStatus: "PARSED" },
    });
    expect(catalog.filters.categories).toEqual([{ id: "MAJOR", label: "학과/전공", count: 2 }]);
    expect(catalog.filters.departments).toEqual([
      { id: "소프트웨어학과", label: "소프트웨어학과", count: 2 },
    ]);
    expect(catalog.filters.professors).toEqual([{ id: "홍길동", label: "홍길동", count: 2 }]);
    expect(catalog.filters.days).toEqual([{ id: "MONDAY", label: "월", count: 2 }]);
  });

  it("counts every professor and every major of a course on its own", () => {
    // "김종규, 박흥경, 여우석" 이라는 존재하지 않는 한 명이 필터에 들어가면 안 된다.
    const catalog = new GenerateCourseCatalog({
      idGenerator: new DefaultCourseIdGenerator(),
      scheduleParser: new KoreanPeriodScheduleParser(),
    }).execute({
      academicYear: 2026,
      semester: "SECOND",
      sourceUrl: "https://example.com/sap",
      rawCourses: [
        rawCourse({
          professors: ["김종규", "박흥경"],
          majorNames: ["미디어MD크리에이터", "영상콘텐츠 제작"],
        }),
      ],
    });

    expect(catalog.filters.professors).toEqual([
      { id: "김종규", label: "김종규", count: 1 },
      { id: "박흥경", label: "박흥경", count: 1 },
    ]);
    expect(catalog.filters.majors.map((major) => major.label)).toEqual([
      "미디어MD크리에이터",
      "영상콘텐츠 제작",
    ]);
    expect(catalog.courses[0]?.professors).toEqual(["김종규", "박흥경"]);
  });

  it("counts a day once per course even when the course meets twice that day", () => {
    const catalog = new GenerateCourseCatalog({
      idGenerator: new DefaultCourseIdGenerator(),
      scheduleParser: new KoreanPeriodScheduleParser(),
    }).execute({
      academicYear: 2026,
      semester: "SECOND",
      sourceUrl: "https://example.com/sap",
      rawCourses: [
        rawCourse({
          classTime:
            "월 1교시 09:00-09:50 (은혜관-2220-강의실)월 1교시 09:00-09:50 (기도관-1250-실습실)",
        }),
      ],
    });

    expect(catalog.courses[0]?.schedule.meetings).toHaveLength(2);
    expect(catalog.filters.days).toEqual([{ id: "MONDAY", label: "월", count: 1 }]);
  });

  it("marks a course as remote when 수강자격 mentions 원격수업 or 온라인 과목", () => {
    const catalog = new GenerateCourseCatalog({
      idGenerator: new DefaultCourseIdGenerator(),
      scheduleParser: new KoreanPeriodScheduleParser(),
    }).execute({
      academicYear: 2026,
      semester: "SECOND",
      sourceUrl: "https://example.com/sap",
      rawCourses: [
        rawCourse({ qualification: "원격수업 / 전체학년", classTime: "" }),
        rawCourse({ courseCode: "SW1002", qualification: "비동시적원격수업", classTime: "" }),
        rawCourse({ courseCode: "SW1003", qualification: "동시적원격수업" }),
        rawCourse({
          courseCode: "SW1004",
          qualification: "뷰티패션콘텐츠학과 / 석사과정 / 한국어 강의 / 온라인 과목",
          classTime: "",
        }),
        rawCourse({ courseCode: "SW1005", qualification: "간호학(주) [ 1학년 ]", classTime: "" }),
      ],
    });

    expect(catalog.courses.map((course) => course.remote)).toEqual([true, true, true, true, false]);
  });

  it("uses collected areas for core and micro degree courses", () => {
    const catalog = new GenerateCourseCatalog({
      idGenerator: new DefaultCourseIdGenerator(),
      scheduleParser: new KoreanPeriodScheduleParser(),
    }).execute({
      academicYear: 2026,
      semester: "SECOND",
      sourceUrl: "https://example.com/sap",
      rawCourses: [
        rawCourse(),
        rawCourse({
          courseCode: "GE70001",
          category: "CORE_LIBERAL_ARTS",
          departmentName: "리나시타교양대학",
          areas: ["시민과 사회(기초학문)"],
        }),
        rawCourse({
          courseCode: "MD10001",
          category: "MICRO_DEGREE",
          departmentName: "마이크로디그리대학",
          areas: ["스마트푸드테크", "베이커리, 카페 창업", "베이커리 카페 창업"],
        }),
        rawCourse({ courseCode: "GE61002", category: "BASIC_LIBERAL_ARTS", areas: [] }),
      ],
    });

    expect(catalog.courses.map((course) => course.areas.map((area) => area.name))).toEqual([
      [],
      ["시민과 사회(기초학문)"],
      ["스마트푸드테크", "베이커리, 카페 창업"],
      [],
    ]);
    expect(catalog.filters.areas).toEqual([
      {
        id: "베이커리-카페-창업",
        label: "베이커리, 카페 창업",
        count: 1,
        category: "MICRO_DEGREE",
      },
      { id: "스마트푸드테크", label: "스마트푸드테크", count: 1, category: "MICRO_DEGREE" },
      {
        id: "시민과-사회-기초학문",
        label: "시민과 사회(기초학문)",
        count: 1,
        category: "CORE_LIBERAL_ARTS",
      },
    ]);
  });

  it("rejects duplicate generated course IDs", () => {
    const generator = new GenerateCourseCatalog({
      idGenerator: new DefaultCourseIdGenerator(),
      scheduleParser: new KoreanPeriodScheduleParser(),
    });
    expect(() =>
      generator.execute({
        academicYear: 2026,
        semester: "SECOND",
        sourceUrl: "https://example.com/sap",
        rawCourses: [rawCourse(), rawCourse()],
      }),
    ).toThrow("강좌 ID는 중복될 수 없습니다");
  });
});
