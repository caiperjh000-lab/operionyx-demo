// 지금 동작 고정 시험 (1) — Claude 실행 인자와 명령어 목록.
// 봇이 Claude를 띄울 때 넘기는 인자를 여섯 역할(오너 · 예약 · 요약 · 리뷰어 · 중재자 · 최종 수정 확인)과
// 설정 조합마다 기준 파일(test/fixtures/argv-golden.json)과 순서까지 그대로 비교한다. 표준 입력은 길이와 지문을 비교한다.
// 슬래시 명령 목록과 한국어 명령 별칭도 같이 본다.
// 기준 파일은 main의 2b9c570(PR #6~#10까지 합쳐진 봇) 동작을 찍은 것이다 (처음 기준은 6576fda). 기능 스위치를 켜지 않았는데 여기가 달라지면 이 시험이 실패한다.
// 봇은 시험마다 따로 띄운 프로세스에서 돌린다 (tools/argv-case.mjs). 실제 Claude와 디스코드는 쓰지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeClaudeBin } from "../tools/fake-bin.mjs";
import {
  ARGV_COLUMNS, ROLES, argvCaseNames, findGit, readGolden, recordArgvColumn, recordCommands, recordGitReview, sameAsGolden, textRefs, textsOf,
} from "../tools/argv-case.mjs";

const golden = readGolden("argv-golden.json");
const FAKE = process.env.FAKE_SCRIPT_BIN || fakeClaudeBin();
const gitExe = findGit();
const noFake = FAKE ? false : "가짜 Claude 실행 파일을 만들 수 없음 (윈도우는 Node 25.5 이상 필요)";
const needsFake = { skip: noFake, timeout: 180_000 };
const needsFakeAndGit = { skip: noFake || (gitExe ? false : "git이 없음"), timeout: 180_000 };
const win = process.platform === "win32";

// 한 열(설정 조합)을 돌려 기준 파일과 비교한다. 그 열에서 여섯 역할이 모두 나왔는지도 본다.
async function column(name) {
  const got = await recordArgvColumn(name, { fake: FAKE, texts: textsOf(golden) });
  sameAsGolden(got, golden);
  const roles = new Set(Object.values(got).flatMap((c) => (c.calls || []).map((call) => call.role)));
  assert.deepEqual([...roles].sort(), [...ROLES].sort(), `${name}: 여섯 역할이 모두 실행돼야 한다`);
  return got;
}

test("인자 고정: 기본 설정 (여섯 역할)", needsFake, async () => {
  await column("기본");
});

test("인자 고정: 진행 표시 있음 (여섯 역할)", needsFake, async () => {
  await column("진행 표시 있음");
});

test("인자 고정: 채팅 승인 켬 (여섯 역할)", needsFake, async () => {
  await column("채팅 승인 켬");
});

test("인자 고정: 이어가는 대화 (여섯 역할)", needsFake, async () => {
  await column("이어가는 대화");
});

test("인자 고정: 도구 최소화 끔 (여섯 역할)", needsFake, async () => {
  await column("도구 최소화 끔");
});

test("인자 고정: 모델 지정 (여섯 역할)", needsFake, async () => {
  await column("모델 지정");
});

test("인자 고정: 추가 옵션 (여섯 역할)", needsFake, async () => {
  await column("추가 옵션");
});

// 윈도우에서는 봇이 켜지기 전에 끝나므로 가짜 Claude가 없어도 확인할 수 있다
test("인자 고정: 샌드박스 켬 (리눅스·macOS는 여섯 역할, 윈도우는 켜지지 않고 까닭을 알린다)", { skip: win ? false : noFake, timeout: 180_000 }, async () => {
  if (!win) return void (await column("샌드박스 켬"));
  const got = await recordArgvColumn("샌드박스 켬", { fake: FAKE || "", texts: textsOf(golden) });
  assert.deepEqual(Object.keys(got), ["샌드박스 켬/시작 거부 (윈도우)"]);
  sameAsGolden(got, golden);
});

test("인자 고정: git 작업 폴더에서의 검토 흐름 (변경 내역이 지시문에 실린다)", needsFakeAndGit, async () => {
  const got = await recordGitReview({ fake: FAKE, gitExe, texts: textsOf(golden) });
  assert.deepEqual(Object.keys(got), ["git 작업 폴더/review"]);
  sameAsGolden(got, golden);
});

test("명령어 고정: 슬래시 명령 목록과 한국어 명령 별칭", { timeout: 120_000 }, async () => {
  const got = await recordCommands();
  assert.ok(Object.keys(got).length >= 3);
  sameAsGolden(got, golden);
});

test("인자 기준 파일: 정해진 경우가 빠짐없이 있고, 모르는 경우가 없다", () => {
  const names = Object.keys(golden.cases).filter((n) => !n.startsWith("글/")).sort();
  const known = [...new Set([...argvCaseNames("win32"), ...argvCaseNames("linux")])].sort();
  assert.deepEqual(names, known);
  // 이 운영체제에서 비교하는 경우는 모두 기준 파일에 있다
  for (const name of argvCaseNames()) assert.ok(Object.hasOwn(golden.cases, name), `기준 파일에 없는 경우: ${name}`);
  // 열마다 네 가지 일(오너 작업 · 예약 · 요약 · 검토 흐름)이 모두 있다
  for (const col of ARGV_COLUMNS) assert.equal(col.cases.length, 4, col.name);
});

test("인자 기준 파일: 긴 글 표는 빠짐없이 쓰이고, 경우가 가리키는 글은 모두 표에 있다", () => {
  const table = Object.keys(golden.cases).filter((n) => n.startsWith("글/")).sort();
  const used = [...new Set(Object.entries(golden.cases).filter(([n]) => !n.startsWith("글/")).flatMap(([, v]) => textRefs(v)))].sort();
  assert.deepEqual(used, table);
  for (const name of table) {
    const lines = golden.cases[name];
    assert.ok(Array.isArray(lines) && lines.length > 0 && lines.every((l) => typeof l === "string"), `${name}: 줄 목록이어야 한다`);
  }
});
