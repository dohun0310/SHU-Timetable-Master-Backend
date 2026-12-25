import type { RawCourse } from "../ports/course-source.js";
import type {
  AreaFilter,
  CatalogFilter,
  Course,
  CourseCatalog,
  CourseCategory,
} from "../../domain/schemas/catalog-schema.js";
import { catalogSchema } from "../../domain/schemas/catalog-schema.js";
import type { CourseIdGenerator } from "../../domain/services/course-id-generator.js";
import type { ScheduleParser } from "../../domain/services/schedule-parser.js";
import type { Semester } from "../../domain/value-objects/semester.js";

const categoryLabels: Record<CourseCategory, string> = {
  BASIC_LIBERAL_ARTS: "기초교양",
  CORE_LIBERAL_ARTS: "핵심교양",
  MICRO_DEGREE: "마이크로디그리",
  MAJOR: "학과/전공",
  TEACHING: "교직",
};

export interface GenerateCourseCatalogInput {
  academicYear: number;
  semester: Semester;
  sourceUrl: string;
  rawCourses: RawCourse[];
}

export interface GenerateCourseCatalogDependencies {
  idGenerator: CourseIdGenerator;
  scheduleParser: ScheduleParser;
  now?: () => Date;
}

function organization(name: string | null) {
  if (!name?.trim()) return null;
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return { id: normalized, name: name.trim() };
}

function createFilters(values: Array<{ id: string; label: string }>): CatalogFilter[] {
  const counts = new Map<string, CatalogFilter>();
  for (const value of values) {
    const current = counts.get(value.id);
    if (current) current.count += 1;
    else counts.set(value.id, { ...value, count: 1 });
  }
  return [...counts.values()].sort((left, right) => left.label.localeCompare(right.label, "ko"));
}

// SAP은 원격수업을 강의유형이 아니라 수강자격에 적는다. 학부는 "원격수업", "비동시적원격수업",
// "동시적원격수업"으로, 대학원은 "온라인 과목"으로 적는다.
const remoteMarkers = ["원격수업", "온라인 과목"];

function isRemote(raw: RawCourse): boolean {
  return remoteMarkers.some((marker) => raw.qualification.includes(marker));
}

// 이름이 달라도 정규화한 id가 같으면 한 분야로 본다. 그래야 필터에서 한 강좌를 두 번 세지 않는다.
function areasOf(raw: RawCourse): Course["areas"] {
  const areas = new Map<string, Course["areas"][number]>();
  for (const name of raw.areas) {
    const area = organization(name);
    if (area && !areas.has(area.id)) areas.set(area.id, area);
  }
  return [...areas.values()];
}

// 같은 이름의 분야가 다른 이수구분에 있을 수 있으므로 이수구분과 함께 센다.
function createAreaFilters(courses: Course[]): AreaFilter[] {
  const counts = new Map<string, AreaFilter>();
  for (const course of courses) {
    for (const area of course.areas) {
      const key = `${course.category}|${area.id}`;
      const current = counts.get(key);
      if (current) current.count += 1;
      else counts.set(key, { id: area.id, label: area.name, count: 1, category: course.category });
    }
  }
  return [...counts.values()].sort((left, right) => left.label.localeCompare(right.label, "ko"));
}

// 강의실이 둘이면 같은 요일에 meeting이 둘 생긴다. 요일 필터는 강좌 수를 세야 하므로 요일별로 한 번만 센다.
function distinctDays(course: Course): Array<{ id: string; label: string }> {
  const days = new Map<string, { id: string; label: string }>();
  for (const meeting of course.schedule.meetings) {
    days.set(meeting.day, { id: meeting.day, label: meeting.dayLabel });
  }
  return [...days.values()];
}

export class GenerateCourseCatalog {
  private readonly now: () => Date;

  constructor(private readonly dependencies: GenerateCourseCatalogDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  execute(input: GenerateCourseCatalogInput): CourseCatalog {
    const generatedAt = this.now().toISOString();
    const courses = input.rawCourses.map((raw): Course => {
      const department = organization(raw.departmentName);
      const majors = raw.majorNames.flatMap((name) => {
        const major = organization(name);
        return major ? [major] : [];
      });
      return {
        id: this.dependencies.idGenerator.generate({
          academicYear: input.academicYear,
          semester: input.semester,
          courseCode: raw.courseCode,
          classNumber: raw.classNumber,
          departmentId: department?.id ?? null,
        }),
        academicYear: input.academicYear,
        semester: input.semester,
        category: raw.category,
        categoryLabel: categoryLabels[raw.category],
        department,
        majors,
        areas: areasOf(raw),
        courseCode: raw.courseCode,
        classNumber: raw.classNumber,
        name: raw.courseName,
        professors: raw.professors,
        credits: raw.credits,
        hours: raw.hours,
        remote: isRemote(raw),
        schedule: this.dependencies.scheduleParser.parse(raw.classTime),
        source: { tab: raw.tab, collectedAt: generatedAt },
      };
    });

    return catalogSchema.parse({
      meta: {
        academicYear: input.academicYear,
        semester: input.semester,
        generatedAt,
        source: input.sourceUrl,
        courseCount: courses.length,
      },
      filters: {
        categories: createFilters(
          courses.map((course) => ({ id: course.category, label: course.categoryLabel })),
        ),
        departments: createFilters(
          courses.flatMap((course) =>
            course.department ? [{ id: course.department.id, label: course.department.name }] : [],
          ),
        ),
        // 전공과 교수는 강좌마다 여럿일 수 있다. 필터는 개별 값으로 세어야
        // "김종규"로 검색했을 때 그가 함께 가르치는 강좌까지 잡힌다.
        majors: createFilters(
          courses.flatMap((course) =>
            course.majors.map((major) => ({ id: major.id, label: major.name })),
          ),
        ),
        professors: createFilters(
          courses.flatMap((course) =>
            course.professors.map((professor) => ({ id: professor, label: professor })),
          ),
        ),
        days: createFilters(courses.flatMap(distinctDays)),
        areas: createAreaFilters(courses),
      },
      courses,
    });
  }
}
