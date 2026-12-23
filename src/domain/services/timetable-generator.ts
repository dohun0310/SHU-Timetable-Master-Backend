import type { Course } from "../schemas/catalog-schema.js";
import { weekdays, type Weekday } from "../value-objects/course-schedule.js";
import type { TimetableConflictDetector } from "./timetable-conflict-detector.js";

export interface TimetableBasket {
  label: string;
  required: boolean;
  courses: Course[];
}

export interface TimetableConstraints {
  freeDays?: Weekday[] | undefined;
  avoidBefore?: string | undefined;
  avoidAfter?: string | undefined;
  minCredits?: number | undefined;
  maxCredits?: number | undefined;
}

export interface GenerateTimetablesInput {
  baskets: TimetableBasket[];
  constraints?: TimetableConstraints | undefined;
  limit: number;
}

export interface Timetable {
  courses: Course[];
  totalCredits: number;
  days: Weekday[];
  freeDays: Weekday[];
}

export interface TimetableGenerationResult {
  count: number;
  truncated: boolean;
  timetables: Timetable[];
}

// 시간표가 온전히 파싱되지 않은 강좌는 충돌 판정을 신뢰할 수 없다.
// 잘못된 시간표를 조용히 만들어 주는 것보다 거부하는 편이 낫다.
export class UnschedulableCourseError extends Error {
  constructor(readonly courses: Course[]) {
    super(
      `강의시간을 온전히 알 수 없어 시간표를 만들 수 없는 강좌가 있습니다: ${courses
        .map((course) => course.name)
        .join(", ")}`,
    );
    this.name = "UnschedulableCourseError";
  }
}

// 바구니 위치별로 아직 고를 수 있는 후보 번호. null이면 그 바구니는 이미 정했다.
type Domains = (number[] | null)[];

// 후보가 많으면 조합 수가 폭발한다. 탐색 노드에 상한을 두고, 걸리면 잘렸다고 알린다.
const maxSearchNodes = 200_000;

// 탐색은 요청을 처리하는 스레드에서 돈다. 요청 하나가 다른 API 응답을 오래 붙잡지 않도록
// 탐색 시간에도 상한을 두고, 넘으면 노드 상한과 마찬가지로 잘렸다고 알린다.
const searchBudgetMs = 100;
// 시각을 노드마다 읽으면 그 자체가 비용이 되므로 일정 노드마다 한 번만 확인한다.
const clockCheckInterval = 1_000;

export class TimetableGenerator {
  constructor(
    private readonly conflicts: TimetableConflictDetector,
    private readonly now: () => number = () => performance.now(),
  ) {}

  generate(input: GenerateTimetablesInput): TimetableGenerationResult {
    this.rejectUnschedulable(input.baskets);

    const constraints = input.constraints ?? {};

    // 요일과 시간대는 강좌 하나만 보고도 판정할 수 있다. 탐색 전에 미리 걸러 두면 가지치기가 줄어든다.
    const baskets = input.baskets.map((basket) => ({
      required: basket.required,
      courses: basket.courses.filter((course) => this.fitsTimeConstraints(course, constraints)),
    }));

    if (baskets.some((basket) => basket.required && basket.courses.length === 0)) {
      return { count: 0, truncated: false, timetables: [] };
    }

    // 후보 강좌에 번호를 매긴다. 바구니마다 아직 고를 수 있는 후보 번호를 들고 탐색한다.
    const candidates = baskets.flatMap((basket) => basket.courses);
    const initial: Domains = [];
    let offset = 0;
    for (const basket of baskets) {
      initial.push(basket.courses.map((_, index) => offset + index));
      offset += basket.courses.length;
    }

    // 한 강좌와 함께 고를 수 없는 후보 목록. 그 강좌를 처음 고를 때 한 번만 계산한다.
    // 같은 강좌를 두 바구니에 담을 수 있다. 강의시간이 없는 강좌는 자기 자신과도 겹치지 않아
    // 충돌 검사만으로는 걸러지지 않으므로 id로 막는다.
    const clashRows: (Uint8Array | undefined)[] = [];
    const clashesWith = (index: number): Uint8Array => {
      const cached = clashRows[index];
      if (cached) return cached;
      const course = candidates[index]!;
      const row = new Uint8Array(candidates.length);
      for (const [other, candidate] of candidates.entries()) {
        if (candidate.id === course.id || this.conflict(course, candidate)) row[other] = 1;
      }
      clashRows[index] = row;
      return row;
    };

    // limit + 1 개까지 모아 보면 상한에 걸렸는지를 정확히 알 수 있다.
    const wanted = input.limit + 1;
    const found: Course[][] = [];
    // 고른 강좌와 그 강좌가 나온 바구니의 원래 위치. 응답은 사용자가 담은 바구니 순서로 돌려준다.
    const chosen: { position: number; course: Course }[] = [];
    const startedAt = this.now();
    let visited = 0;
    let stopped = false;
    let exhausted = true;

    // domains[position]이 null이면 그 바구니는 이미 정했다(강좌를 골랐거나 선택 바구니를 비웠다).
    const search = (domains: Domains, credits: number): void => {
      if (found.length >= wanted || stopped) {
        exhausted = false;
        return;
      }

      // 남은 후보가 가장 적은 바구니부터 고른다. 담은 순서대로 고르면 앞에서 고른 분반이
      // 뒤 바구니의 분반과 모두 겹칠 때 중간 조합을 다 만들고서야 실패를 알게 되어,
      // 가능한 시간표가 있어도 탐색 상한에 먼저 걸린다. 선택 바구니는 비우는 경우도 한 갈래로 센다.
      // 갈래 수가 같으면 담은 순서를 따른다.
      let position = -1;
      let fewest = Number.POSITIVE_INFINITY;
      for (const [index, domain] of domains.entries()) {
        if (!domain) continue;
        const branches = domain.length + (baskets[index]!.required ? 0 : 1);
        if (branches < fewest) {
          fewest = branches;
          position = index;
        }
      }

      if (position === -1) {
        // 바구니가 모두 선택이면 아무것도 고르지 않은 조합도 끝까지 내려온다. 강좌가 없는 시간표는
        // 결과가 아니므로 세지 않는다.
        if (
          chosen.length > 0 &&
          (constraints.minCredits === undefined || credits >= constraints.minCredits)
        ) {
          found.push(
            chosen
              .toSorted((left, right) => left.position - right.position)
              .map((pick) => pick.course),
          );
        }
        return;
      }

      const basket = baskets[position]!;

      for (const index of domains[position]!) {
        visited += 1;
        // 한 번 멈추면 바깥 단계의 남은 후보도 더 보지 않는다.
        if (
          stopped ||
          visited >= maxSearchNodes ||
          (visited % clockCheckInterval === 0 && this.now() - startedAt > searchBudgetMs)
        ) {
          stopped = true;
          exhausted = false;
          break;
        }

        const course = candidates[index]!;
        if (
          constraints.maxCredits !== undefined &&
          credits + course.credits > constraints.maxCredits
        ) {
          continue;
        }

        // 고른 강좌와 겹치는 후보를 남은 바구니에서 미리 지운다. 필수 바구니의 후보가 다 사라지면
        // 이 강좌로는 시간표를 완성할 수 없으므로 더 내려가지 않는다.
        const clashes = clashesWith(index);
        const remaining = domains.map((domain, other) =>
          domain && other !== position
            ? domain.filter((candidate) => clashes[candidate] === 0)
            : null,
        );
        if (
          remaining.some(
            (domain, other) => domain !== null && domain.length === 0 && baskets[other]!.required,
          )
        ) {
          continue;
        }

        chosen.push({ position, course });
        search(remaining, credits + course.credits);
        chosen.pop();

        if (found.length >= wanted) return;
      }

      if (!basket.required) {
        search(
          domains.map((domain, other) => (other === position ? null : domain)),
          credits,
        );
      }
    };

    search(initial, 0);

    const truncated = !exhausted || found.length > input.limit;
    const timetables = found.slice(0, input.limit).map((courses) => this.toTimetable(courses));

    return { count: timetables.length, truncated, timetables };
  }

  private conflict(left: Course, right: Course): boolean {
    return this.conflicts.conflicts(left.schedule.meetings, right.schedule.meetings);
  }

  private rejectUnschedulable(baskets: TimetableBasket[]): void {
    const refused = baskets
      .flatMap((basket) => basket.courses)
      .filter(
        (course) =>
          course.schedule.parseStatus === "UNPARSED" ||
          course.schedule.parseStatus === "PARTIALLY_PARSED",
      );

    if (refused.length > 0) throw new UnschedulableCourseError(refused);
  }

  // 강의시간이 없는 강좌(사이버 강의 등)는 어떤 요일·시간대와도 부딪히지 않으므로 항상 통과한다.
  private fitsTimeConstraints(course: Course, constraints: TimetableConstraints): boolean {
    return course.schedule.meetings.every((meeting) => {
      if (constraints.freeDays?.includes(meeting.day)) return false;
      if (constraints.avoidBefore && (meeting.startTime ?? "00:00") < constraints.avoidBefore) {
        return false;
      }
      if (constraints.avoidAfter && (meeting.endTime ?? "23:59") > constraints.avoidAfter) {
        return false;
      }
      return true;
    });
  }

  private toTimetable(courses: Course[]): Timetable {
    const used = new Set(
      courses.flatMap((course) => course.schedule.meetings.map((meeting) => meeting.day)),
    );

    return {
      courses,
      totalCredits: courses.reduce((sum, course) => sum + course.credits, 0),
      days: weekdays.filter((day) => used.has(day)),
      freeDays: weekdays.filter((day) => !used.has(day)),
    };
  }
}
