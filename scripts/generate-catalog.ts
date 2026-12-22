import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { assertCatalogNotShrunk } from "../src/application/use-cases/check-catalog-shrinkage.js";
import { GenerateCourseCatalog } from "../src/application/use-cases/generate-course-catalog.js";
import { PrepareCourseCatalogSession } from "../src/application/use-cases/prepare-course-catalog-session.js";
import { loadAppConfigFromDotenv } from "../src/config/app-config.js";
import { DefaultCourseIdGenerator } from "../src/domain/services/course-id-generator.js";
import { KoreanPeriodScheduleParser } from "../src/domain/services/schedule-parser.js";
import {
  formatDuration,
  formatProgress,
} from "../src/infrastructure/console/collection-progress-reporter.js";
import { JsonFileCourseCatalogRepository } from "../src/infrastructure/json/json-file-course-catalog-repository.js";
import { loadCourseCatalog } from "../src/infrastructure/json/load-course-catalog.js";
import {
  PlaywrightCourseCatalogPage,
  shinhanSapPageSelectors,
} from "../src/infrastructure/sap/playwright-course-catalog-page.js";
import { ShinhanSapCourseCollector } from "../src/infrastructure/sap/shinhan-sap-course-collector.js";

async function main(): Promise<void> {
  const config = loadAppConfigFromDotenv();

  // 직전 카탈로그를 주면 새로 수집한 강좌 수와 비교해, 크게 줄었을 때 저장하지 않고 실패한다.
  // 수집을 시작하기 전에 읽어 두어야 경로가 틀렸을 때 수집을 기다리지 않고 바로 멈춘다.
  const { values } = parseArgs({ options: { "previous-catalog": { type: "string" } } });
  const previousPath = values["previous-catalog"];
  const previous = previousPath ? await loadCourseCatalog(resolve(previousPath)) : null;

  // 학과 순회는 학과마다 페이지를 통째로 다시 로드해야 한다. 세션이 독립된 페이지를 여러 개 띄워 나눠 맡긴다.
  const pages = Array.from(
    { length: config.sapConcurrency },
    () =>
      new PlaywrightCourseCatalogPage({
        url: config.sapCourseUrl,
        headless: config.playwrightHeadless,
        selectors: shinhanSapPageSelectors,
        credentials: { user: config.sapUser, password: config.sapPassword },
      }),
  );
  const startedAt = Date.now();

  try {
    console.log(
      `${config.targetAcademicYear}학년도 ${config.targetSemester} 강좌 수집 시작` +
        ` (페이지 ${config.sapConcurrency}개)`,
    );

    await Promise.all(
      pages.map((page) =>
        new PrepareCourseCatalogSession(page).execute({
          academicYear: config.targetAcademicYear,
          semester: config.targetSemester,
        }),
      ),
    );

    const collector = new ShinhanSapCourseCollector(
      pages.map((page) => page.getCollectionPage()),
      (progress) => {
        console.log(formatProgress(progress));
      },
    );
    const rawCourses = await collector.collect();

    const catalog = new GenerateCourseCatalog({
      idGenerator: new DefaultCourseIdGenerator(),
      scheduleParser: new KoreanPeriodScheduleParser(),
    }).execute({
      academicYear: config.targetAcademicYear,
      semester: config.targetSemester,
      sourceUrl: config.sapCourseUrl,
      rawCourses,
    });
    if (previous) {
      assertCatalogNotShrunk(previous, catalog);
      console.log(
        `직전 카탈로그(${previous.meta.academicYear}학년도 ${previous.meta.semester}, ` +
          `${previous.meta.courseCount}건)와 강좌 수를 비교했습니다.`,
      );
    }

    const outputPath = resolve("generated/catalog.json");
    await new JsonFileCourseCatalogRepository(outputPath).save(catalog);

    console.log(
      `수집 완료: ${catalog.meta.courseCount}건 (${formatDuration(Date.now() - startedAt)})`,
    );
    console.log(`강좌 카탈로그 생성 완료: ${outputPath}`);
  } finally {
    await Promise.all(pages.map((page) => page.close()));
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
