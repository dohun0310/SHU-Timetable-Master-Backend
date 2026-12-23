import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PlaywrightSapCollectionPage } from "../../src/infrastructure/sap/playwright-sap-collection-page.js";

let browser: Awaited<ReturnType<typeof chromium.launch>>;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser.close();
});

describe("PlaywrightSapCollectionPage", () => {
  it("checks the same visible SAP tab it clicked", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent(`
      <div ct="TSITM_standards" style="visibility:hidden">숨김</div>
      <div ct="TSITM_standards">기초교양</div>
      <div ct="TSITM_standards">
        <button class="lsTbsv5-ItemTitle" onclick="this.parentElement.setAttribute('selected', '')">핵심교양</button>
      </div>
    `);
    await new PlaywrightSapCollectionPage(page).selectTab(1);
    expect(await page.locator("[selected]").innerText()).toBe("핵심교양");
    await page.close();
  }, 10000);

  it("retries a SAP tab when the first click is ignored", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent(`
      <div ct="TSITM_standards">기초교양</div>
      <div ct="TSITM_standards">
        <button class="lsTbsv5-ItemTitle" onclick="if (this.disabledOnce) this.parentElement.setAttribute('selected', ''); this.disabledOnce = true">핵심교양</button>
      </div>
    `);
    await new PlaywrightSapCollectionPage(page).selectTab(1);
    expect(await page.locator("[selected]").innerText()).toBe("핵심교양");
    await page.close();
  }, 30000);

  it("reads filter options and SAP table rows", async () => {
    const page = await browser.newPage();
    await page.route("**/sap/bc/webdynpro/**", async (route) => {
      await route.fulfill({ status: 200, body: "ok" });
    });
    await page.setContent(`
      <input ct="CB" id="global-1"><span id="global-1-btn"></span>
      <input ct="CB" id="global-2"><span id="global-2-btn"></span>
      <input ct="CB" id="global-3"><span id="global-3-btn"></span>
      <input ct="CB" id="filter" lsdata="{4:'a'}"><button id="filter-btn">open</button>
      <div ct="LIB_I" data-itemkey="a">Category A</div>
      <div id="option-b" ct="LIB_I" data-itemkey="b">Category B</div>
      <button ct="B">조회</button>
      <table ct="ST"><thead><tr>
        <th><span ct="CP">강의유형</span></th><th><span ct="CP">과목번호</span></th>
        <th><span ct="CP">담당교수</span></th><th><span ct="CP">강의시간</span></th>
        <th><span ct="CP">주관학과</span></th>
      </tr></thead><tbody id="table-contentTBody">
        <tr rr="1"><td cc="0">이론</td><td cc="1">GE61002</td><td cc="2">홍길동</td><td cc="3">월 1-2</td><td cc="4">리나시타교양대학</td></tr>
      </tbody></table>
      <script>
        window.application = {
          lightspeed: {
            oGetControlById: () => ({
              getValue: () => document.querySelector('#filter').getAttribute('lsdata').match(/4:'([^']*)'/)?.[1] ?? '',
              setText: (value) => { document.querySelector('#filter').value = value; },
              setValue: (value) => { document.querySelector('#filter').setAttribute('lsdata', "{4:'" + value + "'}"); },
            }),
          },
        };
      </script>
    `);
    const collectionPage = new PlaywrightSapCollectionPage(page);

    await expect(collectionPage.listFilterOptions(0)).resolves.toEqual([
      { key: "a", label: "Category A" },
      { key: "b", label: "Category B" },
    ]);
    await collectionPage.selectFilterOption(0, "b");
    await expect(collectionPage.readRows()).resolves.toEqual([
      [
        "이론",
        "GE61002",
        "홍길동",
        "월 1-2",
        "리나시타교양대학",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
      ],
    ]);

    await page.close();
  });

  it("retries a filter option until SAP keeps the requested value", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <input ct="CB" id="global-1">
      <input ct="CB" id="global-2">
      <input ct="CB" id="global-3">
      <input ct="CB" id="filter"><button id="filter-btn">open</button>
      <div ct="LIB_I" data-itemkey="a">Category A</div>
      <div ct="LIB_I" data-itemkey="b">Category B</div>
      <script>
        let value = 'a';
        let attempts = 0;
        window.application = {
          pendingRequest: false,
          lightspeed: {
            oGetControlById: () => ({
              getValue: () => value,
              setText: () => {},
              setValue: (next) => {
                attempts += 1;
                if (attempts > 1) value = next;
              },
            }),
          },
        };
        window.filterAttempts = () => attempts;
      </script>
    `);
    const collectionPage = new PlaywrightSapCollectionPage(page);

    await collectionPage.listFilterOptions(0);
    await collectionPage.selectFilterOption(0, "b");

    await expect(
      page.evaluate(() =>
        (
          window as unknown as {
            application: {
              lightspeed: { oGetControlById(): { getValue(): string } };
            };
          }
        ).application.lightspeed
          .oGetControlById()
          .getValue(),
      ),
    ).resolves.toBe("b");
    await expect(
      page.evaluate(() => (window as unknown as { filterAttempts(): number }).filterAttempts()),
    ).resolves.toBe(2);
    await page.close();
  }, 10_000);

  it("rejects a search that leaves stale rows without starting a SAP request", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <button ct="B">조회</button>
      <table ct="ST"><tbody id="table-contentTBody">
        <tr rr="1"><td cc="0">이전 조회 결과</td></tr>
      </tbody></table>
      <script>window.application = { pendingRequest: false };</script>
    `);
    const collectionPage = new PlaywrightSapCollectionPage(page);

    await expect(collectionPage.search(50)).rejects.toThrow("이전 조회 결과");
    await page.close();
  });

  it("treats a search without a SAP request as empty only when no rows remain", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <button ct="B">조회</button>
      <table ct="ST"><tbody id="table-contentTBody"></tbody></table>
      <script>window.application = { pendingRequest: false };</script>
    `);
    const collectionPage = new PlaywrightSapCollectionPage(page);

    await expect(collectionPage.search(50)).resolves.toBe(false);
    await page.close();
  });

  it("uses SAP's no-data message even when old table rows remain", async () => {
    const page = await browser.newPage();
    await page.route("**/sap/bc/webdynpro/**", async (route) => route.abort());
    await page.setContent(`
      <button ct="B" onclick="fetch('https://sap.test/sap/bc/webdynpro/search', { method: 'POST' }).catch(() => {})">조회</button>
      <div>해당 테이블에 데이터가 없습니다.</div>
      <table ct="ST"><tbody id="table-contentTBody">
        <tr rr="1"><td cc="0">이전 조회 결과</td></tr>
      </tbody></table>
      <script>window.application = { pendingRequest: false };</script>
    `);
    const collectionPage = new PlaywrightSapCollectionPage(page);

    await expect(collectionPage.search(1_000)).resolves.toBe(false);
    await page.close();
  });

  it("rejects an unanswered SAP request without a no-data message", async () => {
    const page = await browser.newPage();
    await page.route("**/sap/bc/webdynpro/**", async (route) => route.abort());
    await page.setContent(`
      <button ct="B" onclick="fetch('https://sap.test/sap/bc/webdynpro/search', { method: 'POST' }).catch(() => {})">조회</button>
      <table ct="ST"><tbody id="table-contentTBody">
        <tr rr="1"><td cc="0">이전 조회 결과</td></tr>
      </tbody></table>
      <script>window.application = { pendingRequest: false };</script>
    `);
    const collectionPage = new PlaywrightSapCollectionPage(page);

    await expect(collectionPage.search(1_000)).rejects.toThrow("결과를 확정할 수 없습니다");
    await page.close();
  });

  // 인증 화면은 익명 화면에 없던 과목번호·강의시간과 함께 수업평가·학위유형·언어 열을 내려준다.
  // 행 유효성은 과목번호로 판정하므로, 이 배치에서 과목번호가 비면 모든 행이 걸러진다.
  it("reads every row of the authenticated course table", async () => {
    const page = await browser.newPage();
    const headers = [
      "주관학과",
      "전공",
      "과목명",
      "과목번호",
      "분반",
      "계획",
      "수업계획서 영상",
      "수업평가",
      "이수구분",
      "강의시간",
      "담당교수",
      "학위유형",
      "학점/이론/실습",
      "정원",
      "PF/PN여부",
      "강의유형",
      "언어",
      "수강자격",
      "수강유의사항",
    ];
    const values = [
      "리나시타교양대학",
      "리나시타교양대학",
      "공동체돌봄과시민참여",
      "GE81102",
      "001",
      "",
      "실행",
      "",
      "핵심교양",
      "월 1교시 09:00-09:50",
      "김미진",
      "학사과정",
      "3/3/0",
      "44",
      "",
      "",
      "",
      "전체캠퍼스(의정부)",
      "",
    ];
    await page.setContent(`
      <table ct="ST"><thead><tr>
        ${headers.map((header) => `<th><span ct="CP">${header}</span></th>`).join("")}
      </tr></thead><tbody id="table-contentTBody">
        <tr rr="1">${values.map((value, index) => `<td cc="${index}">${value}</td>`).join("")}</tr>
      </tbody></table>
    `);
    const collectionPage = new PlaywrightSapCollectionPage(page);

    const rows = await collectionPage.readRows();

    expect(rows).toHaveLength(1);
    expect(rows[0]?.[1]).toBe("GE81102");
    expect(rows[0]?.[3]).toBe("월 1교시 09:00-09:50");
    // 인증 화면에서 늘어난 열도 함께 읽어 둔다.
    expect(rows[0]).toHaveLength(19);
    expect(rows[0]?.[10]).toBe("전체캠퍼스(의정부)");
    expect(rows[0]?.[17]).toBe("학사과정");

    await page.close();
  });
});
