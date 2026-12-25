import type { CourseCategory } from "../../domain/schemas/catalog-schema.js";

export interface RawCourse {
  category: CourseCategory;
  tab: string;
  // 강좌를 찾은 조회 단위를 담는다. 핵심교양 영역이나 마이크로디그리 과정이 여기에 해당하며, 같은 강좌가
  // 여러 단위에 나오면 모두 담는다.
  areas: string[];
  lectureType: string;
  passFail: boolean;
  courseCode: string;
  // 한 강좌를 여러 교수가 가르치고 여러 전공에 걸칠 수 있다. 주관학과는 언제나 하나다.
  professors: string[];
  majorNames: string[];
  classTime: string;
  requirement: string;
  qualification: string;
  courseName: string;
  departmentName: string | null;
  capacity: number | null;
  classNumber: string;
  credits: number;
  theoryHours: number;
  practiceHours: number;
  hours: number;
}

export interface CourseSource {
  collect(): Promise<RawCourse[]>;
}
