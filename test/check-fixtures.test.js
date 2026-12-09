// 고정 파일 지킴이(tools/check-fixtures.mjs) 시험.
// 이 도구는 합쳐질 지점과 지금을 비교해, 고정 파일(test/fixtures/*-golden.json)에 이미 있던 경우나
// 기존 시험 파일에 이미 있던 줄이 고쳐지거나 사라졌으면 실패한다 (덧붙이기는 통과, 고친 것은 허용 목록에 이유와 함께 적어야 통과).
// 도구를 돌려 보는 시험은 임시 폴더에 만든 작은 git 저장소에서 한다. 이 저장소의 파일은 읽기만 한다.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findOnPath, withoutGitLocation } from "../tools/check-tests-lib.mjs";
import { goldenChanges, readAllowed, removedLines } from "../tools/check-fixtures.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.join(ROOT, "tools", "check-fixtures.mjs");
const isFile = (f) => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};
const gitExe = findOnPath("git", process.env.PATH, { isFile });
const needsGit = { skip: gitExe ? false : "git이 없음", timeout: 120_000 };

// ── 이 저장소의 고정 파일 폴더 ──────────────────────────
function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

test("기준 파일 폴더: 어떤 파일에도 CR 문자가 없다 (윈도우에서 받아도 줄바꿈이 바뀌지 않는다)", () => {
  const files = filesUnder(path.join(ROOT, "test", "fixtures"));
  assert.ok(files.length >= 3, "기준 파일 둘과 허용 목록이 있어야 한다");
  for (const file of files) {
    assert.equal(fs.readFileSync(file).includes(0x0d), false, `${path.relative(ROOT, file)}에 CR 문자가 있다`);
  }
});

test("기준 파일 폴더: .gitattributes에 줄바꿈을 바꾸지 말라는 줄이 있고, 있던 세 줄도 그대로다", () => {
  const lines = fs.readFileSync(path.join(ROOT, ".gitattributes"), "utf8").split("\n").map((l) => l.replace(/\r$/, ""));
  assert.equal(lines.filter((l) => l === "test/fixtures/** -text").length, 1, "test/fixtures/** -text 줄이 한 번 있어야 한다");
  for (const old of ["*.bat text eol=crlf", "*.ps1 text eol=crlf", "*.sh text eol=lf"]) assert.ok(lines.includes(old), `있던 줄: ${old}`);
});

test("허용 목록: 이 저장소의 허용 목록 파일은 정해진 꼴이다", () => {
  const got = readAllowed(fs.readFileSync(path.join(ROOT, "test", "fixtures", "allowed-changes.json"), "utf8"));
  assert.deepEqual(got.problems, []);
  assert.ok(Array.isArray(got.cases) && Array.isArray(got.lines));
});

// ── 판단 부분 (프로그램을 띄우지 않는다) ────────────────
const doc = (cases) => JSON.stringify({ about: ["설명"], cases }, null, 2);

test("경우 비교: 덧붙인 경우는 변경으로 치지 않고, 고치거나 지운 경우만 이름과 함께 돌려준다", () => {
  const base = doc({ 하나: { argv: ["-p", "x"] }, 둘: "글", 셋: [1, 2] });
  assert.deepEqual(goldenChanges(base, doc({ 하나: { argv: ["-p", "x"] }, 둘: "글", 셋: [1, 2], 넷: true })), { changed: [], removed: [] });
  assert.deepEqual(goldenChanges(base, doc({ 하나: { argv: ["-p", "y"] }, 둘: "글", 셋: [1, 2] })), { changed: ["하나"], removed: [] });
  assert.deepEqual(goldenChanges(base, doc({ 하나: { argv: ["-p", "x"] }, 셋: [2, 1] })), { changed: ["셋"], removed: ["둘"] });
});

test("경우 비교: 칸의 순서나 들여쓰기만 다른 것은 같은 것으로 본다", () => {
  const base = JSON.stringify({ cases: { 하나: { a: 1, b: [1, { c: 2, d: 3 }] } } });
  const now = JSON.stringify({ about: ["새 설명"], cases: { 하나: { b: [1, { d: 3, c: 2 }], a: 1 } } }, null, 4);
  assert.deepEqual(goldenChanges(base, now), { changed: [], removed: [] });
});

test("경우 비교: 지금 파일이 없거나 읽을 수 없으면 있던 경우가 모두 사라진 것으로 본다", () => {
  const base = doc({ 하나: 1, 둘: 2 });
  assert.deepEqual(goldenChanges(base, null), { changed: [], removed: ["하나", "둘"] });
  assert.deepEqual(goldenChanges(base, "{ 깨진 글"), { changed: [], removed: ["하나", "둘"] });
  assert.deepEqual(goldenChanges(base, JSON.stringify({ cases: [] })), { changed: [], removed: ["하나", "둘"] });
});

test("경우 비교: 그 지점의 파일을 읽을 수 없으면 비교하지 못했다고 알린다", () => {
  assert.equal(goldenChanges("{ 깨진 글", doc({ 하나: 1 })), null);
  assert.equal(goldenChanges(JSON.stringify({ about: [] }), doc({ 하나: 1 })), null);
});

test("줄 비교: 줄을 더하기만 하면 사라진 줄이 없다", () => {
  const base = "a\nb\nc\n";
  assert.deepEqual(removedLines(base, "a\nb\nc\nd\n"), []);
  assert.deepEqual(removedLines(base, "0\na\nx\nb\ny\nc\n"), []);
  assert.deepEqual(removedLines(base, base), []);
});

test("줄 비교: 고치거나 지운 줄을 그 지점의 줄 번호와 함께 돌려준다", () => {
  const base = "하나\n둘\n셋\n넷\n";
  assert.deepEqual(removedLines(base, "하나\n둘!\n셋\n넷\n"), [{ line: 2, text: "둘" }]);
  assert.deepEqual(removedLines(base, "하나\n넷\n"), [{ line: 2, text: "둘" }, { line: 3, text: "셋" }]);
  assert.deepEqual(removedLines(base, ""), [{ line: 1, text: "하나" }, { line: 2, text: "둘" }, { line: 3, text: "셋" }, { line: 4, text: "넷" }]);
});

test("줄 비교: 줄의 자리를 옮긴 것, 들여쓰기를 바꾼 것도 고친 것으로 본다", () => {
  assert.deepEqual(removedLines("a\nb\nc\n", "b\nc\na\n"), [{ line: 1, text: "a" }]);
  assert.deepEqual(removedLines("test(() => {\n  a();\n});\n", "describe(() => {\n  test(() => {\n    a();\n  });\n});\n"), [
    { line: 1, text: "test(() => {" },
    { line: 2, text: "  a();" },
  ]);
});

test("줄 비교: 같은 줄이 여러 번 있으면 그 개수만큼 남아 있어야 한다", () => {
  assert.deepEqual(removedLines("});\nx\n});\n", "});\nx\n"), [{ line: 3, text: "});" }]);
  assert.deepEqual(removedLines("x\nx\nx\n", "x\n"), [{ line: 2, text: "x" }, { line: 3, text: "x" }]);
});

test("줄 비교: 줄바꿈 방식(CRLF)이나 파일 끝의 줄바꿈만 달라진 것은 고친 것으로 보지 않는다", () => {
  assert.deepEqual(removedLines("a\nb\n", "a\r\nb\r\n"), []);
  assert.deepEqual(removedLines("a\r\nb\r\n", "a\nb"), []);
  assert.deepEqual(removedLines("a\nb", "a\nb\n"), []);
});

test("줄 비교: 빈 줄을 지운 것도 고친 것으로 본다", () => {
  assert.deepEqual(removedLines("a\n\nb\n", "a\nb\n"), [{ line: 2, text: "" }]);
});

test("허용 목록 읽기: 꼴이 어긋나거나 이유가 없는 항목은 문제로 알린다", () => {
  const ok = readAllowed(JSON.stringify({ about: [], cases: [{ file: "test/fixtures/a-golden.json", case: "하나", reason: "이유" }], lines: [{ file: "test/a.test.js", line: "  x();", reason: "이유" }] }));
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.cases.length, 1);
  assert.equal(ok.lines.length, 1);
  assert.equal(readAllowed("{ 깨진 글").problems.length, 1);
  assert.equal(readAllowed(JSON.stringify([])).problems.length, 1);
  assert.equal(readAllowed(JSON.stringify({ cases: {}, lines: [] })).problems.length, 1);
  assert.equal(readAllowed(JSON.stringify({ cases: [{ file: "f", case: "하나", reason: "  " }], lines: [] })).problems.length, 1, "이유가 빈 항목");
  assert.equal(readAllowed(JSON.stringify({ cases: [{ file: "f", reason: "이유" }], lines: [] })).problems.length, 1, "경우 이름이 없는 항목");
  assert.equal(readAllowed(JSON.stringify({ cases: [], lines: [{ file: "f", line: 3, reason: "이유" }] })).problems.length, 1, "줄이 글이 아닌 항목");
  assert.equal(readAllowed(JSON.stringify({ cases: [], lines: [{ file: "f", line: "", reason: "이유" }] })).problems.length, 0, "빈 줄을 지운 것도 적을 수 있다");
});

test("허용 목록 읽기: 파일이 없으면 빈 목록이다", () => {
  assert.deepEqual(readAllowed(null), { cases: [], lines: [], problems: [] });
});

// ── 도구를 실제로 돌려 본다 (임시 저장소) ───────────────
const GOLDEN = "test/fixtures/sample-golden.json";
const ALLOWED = "test/fixtures/allowed-changes.json";
const OLD_TEST = "test/old.test.js";
const ADDED_TEST = "test/added.test.js";
const HELPER = "test/helper.txt";
const ORIGINAL = {
  [GOLDEN]: doc({ "기본/work": { calls: [{ role: "오너", argv: ["-p", "--max-turns", "30"] }] }, "카드/!상태": { 제목: "📋 현재 상태" } }),
  [ALLOWED]: JSON.stringify({ about: [], cases: [], lines: [] }, null, 2),
  "test/baseline.json": JSON.stringify({ tests: [`${OLD_TEST} › 하나`, `${OLD_TEST} › 둘`], added: [{ task: "0-1", tests: [`${ADDED_TEST} › 셋`] }] }, null, 2),
  [OLD_TEST]: 'import test from "node:test";\ntest("하나", () => {\n  check(1);\n});\ntest("둘", () => {\n  check(2);\n});\n',
  [ADDED_TEST]: 'import test from "node:test";\ntest("셋", () => {\n  check(3);\n});\n',
  [HELPER]: "도우미 파일\n둘째 줄\n",
  "README.md": "시험용 저장소\n",
};

let repo = null;
const cleanup = [];
test.after(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const put = (dir, rel, text) => {
  const file = path.join(dir, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const git = (dir, ...args) => {
  const r = spawnSync(gitExe, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: withoutGitLocation(process.env),
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(r.status, 0, `git ${args.join(" ")}\n${r.stdout}${r.stderr}`);
  return r.stdout;
};
// 시험마다 처음 상태로 되돌린 같은 저장소를 쓴다 (저장소를 한 번만 만든다).
function freshRepo() {
  if (!repo) {
    repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "check-fixtures-")));
    cleanup.push(repo);
    for (const [rel, text] of Object.entries(ORIGINAL)) put(repo, rel, text);
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
  } else {
    for (const rel of ["test/new.test.js", "test/fixtures/new-golden.json"]) fs.rmSync(path.join(repo, ...rel.split("/")), { force: true });
    for (const [rel, text] of Object.entries(ORIGINAL)) put(repo, rel, text);
  }
  return repo;
}
// 도구를 돌린다. 돌려주는 것: { code, out }
function tool(dir, args = ["--base", "HEAD"], env = {}) {
  const base = withoutGitLocation(process.env);
  for (const name of Object.keys(base)) if (/^CHECK_FIXTURES_BASE$/i.test(name)) delete base[name];
  const r = spawnSync(process.execPath, [TOOL, "--root", dir, ...args], { cwd: dir, encoding: "utf8", env: { ...base, ...env }, windowsHide: true, timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const allow = (entries) => JSON.stringify({ about: [], cases: [], lines: [], ...entries }, null, 2);
const withCase = (name, value) => {
  const d = JSON.parse(ORIGINAL[GOLDEN]);
  if (value === undefined) delete d.cases[name];
  else d.cases[name] = value;
  return JSON.stringify(d, null, 2);
};

test("도구: 아무것도 바꾸지 않았으면 통과한다", needsGit, () => {
  const r = tool(freshRepo());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /문제 없음/);
});

test("도구: 고정 파일에 새 경우를 덧붙이면 통과한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, GOLDEN, withCase("기본/schedule", { calls: [] }));
  const r = tool(dir);
  assert.equal(r.code, 0, r.out);
});

test("도구: 있던 경우를 고치면 실패하고, 어느 파일의 어느 경우인지 알려 준다", needsGit, () => {
  const dir = freshRepo();
  put(dir, GOLDEN, withCase("기본/work", { calls: [{ role: "오너", argv: ["-p", "--max-turns", "31"] }] }));
  const r = tool(dir);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(GOLDEN), r.out);
  assert.ok(r.out.includes("기본/work"), r.out);
  assert.ok(!r.out.includes("카드/!상태"), "달라지지 않은 경우는 적지 않는다");
});

test("도구: 고친 경우와 이유를 허용 목록에 적으면 통과한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, GOLDEN, withCase("기본/work", { calls: [] }));
  put(dir, ALLOWED, allow({ cases: [{ file: GOLDEN, case: "기본/work", reason: "승인된 바뀐 뒤" }] }));
  const r = tool(dir);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes("기본/work") && r.out.includes("승인된 바뀐 뒤"), "허용한 변경과 그 이유를 보여 준다");
});

test("도구: 허용 목록에만 있고 실제로는 달라지지 않은 항목이 있으면 실패한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, ALLOWED, allow({ cases: [{ file: GOLDEN, case: "카드/!상태", reason: "쓸데없는 항목" }] }));
  const r = tool(dir);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("카드/!상태"), r.out);
  const dir2 = freshRepo();
  put(dir2, ALLOWED, allow({ lines: [{ file: OLD_TEST, line: "  check(1);", reason: "쓸데없는 항목" }] }));
  assert.equal(tool(dir2).code, 1);
});

test("도구: 있던 경우를 지우면 실패한다 (허용 목록에 적어도 통과하지 않는다)", needsGit, () => {
  const dir = freshRepo();
  put(dir, GOLDEN, withCase("카드/!상태", undefined));
  const r = tool(dir);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes("카드/!상태"), r.out);
  put(dir, ALLOWED, allow({ cases: [{ file: GOLDEN, case: "카드/!상태", reason: "지우고 싶음" }] }));
  assert.equal(tool(dir).code, 1, "지운 경우는 허용 목록으로 통과시킬 수 없다");
});

test("도구: 고정 파일을 통째로 지우거나 읽을 수 없게 만들면 실패한다", needsGit, () => {
  const dir = freshRepo();
  fs.rmSync(path.join(dir, ...GOLDEN.split("/")));
  const gone = tool(dir);
  assert.equal(gone.code, 1, gone.out);
  assert.ok(gone.out.includes("기본/work") && gone.out.includes("카드/!상태"), gone.out);
  put(dir, GOLDEN, "{ 깨진 글");
  assert.equal(tool(dir).code, 1);
});

test("도구: 기존 시험 파일의 줄을 고치면 실패하고, 그 줄을 허용 목록에 적으면 통과한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, OLD_TEST, ORIGINAL[OLD_TEST].replace("  check(1);", "  check(1, { loose: true });"));
  const r = tool(dir);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(OLD_TEST) && r.out.includes("check(1);"), r.out);
  put(dir, ALLOWED, allow({ lines: [{ file: OLD_TEST, line: "  check(1);", reason: "승인된 한 줄" }] }));
  const ok = tool(dir);
  assert.equal(ok.code, 0, ok.out);
});

test("도구: 뒤에 더해진 시험 파일(added에 적힌 파일)의 줄도 지킨다", needsGit, () => {
  const dir = freshRepo();
  put(dir, ADDED_TEST, ORIGINAL[ADDED_TEST].replace("  check(3);\n", ""));
  const r = tool(dir);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(ADDED_TEST), r.out);
});

test("도구: 기존 시험 파일에 줄을 더하기만 하면 통과한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, OLD_TEST, `${ORIGINAL[OLD_TEST]}test("새 시험", () => {\n  check(9);\n});\n`.replace('test("둘"', '// 설명 한 줄\ntest("둘"'));
  const r = tool(dir);
  assert.equal(r.code, 0, r.out);
});

test("도구: 기존 시험 파일을 지우면 실패한다", needsGit, () => {
  const dir = freshRepo();
  fs.rmSync(path.join(dir, ...OLD_TEST.split("/")));
  const r = tool(dir);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(OLD_TEST), r.out);
});

test("도구: 기준선 파일에 이름이 없는 파일은 고쳐도 통과한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, HELPER, "도우미 파일을 고침\n");
  put(dir, "README.md", "고침\n");
  const r = tool(dir);
  assert.equal(r.code, 0, r.out);
});

test("도구: 새 고정 파일과 새 시험 파일을 더하는 것은 통과한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, "test/fixtures/new-golden.json", doc({ 새것: 1 }));
  put(dir, "test/new.test.js", 'import test from "node:test";\ntest("새것", () => {});\n');
  git(dir, "add", "-N", "test/fixtures/new-golden.json", "test/new.test.js");
  try {
    const r = tool(dir);
    assert.equal(r.code, 0, r.out);
  } finally {
    git(dir, "rm", "-q", "--cached", "test/fixtures/new-golden.json", "test/new.test.js");
  }
});

test("도구: 허용 목록에 이유가 없는 항목이 있으면 실패한다", needsGit, () => {
  const dir = freshRepo();
  put(dir, GOLDEN, withCase("기본/work", { calls: [] }));
  put(dir, ALLOWED, allow({ cases: [{ file: GOLDEN, case: "기본/work", reason: "" }] }));
  const r = tool(dir);
  assert.equal(r.code, 1, r.out);
});

test("도구: 비교 지점을 찾을 수 없으면 통과로 치지 않고 '확인하지 못함'으로 끝난다", needsGit, () => {
  const r = tool(freshRepo(), ["--base", "no-such-branch"]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /확인하지 못함/);
  assert.doesNotMatch(r.out, /문제 없음/);
});

test("도구: 비교 지점을 주지 않으면 '확인하지 못함'으로 끝난다", needsGit, () => {
  const r = tool(freshRepo(), []);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /확인하지 못함/);
});

test("도구: 비교 지점은 환경변수(CHECK_FIXTURES_BASE)로도 줄 수 있다", needsGit, () => {
  const dir = freshRepo();
  put(dir, GOLDEN, withCase("기본/work", { calls: [] }));
  assert.equal(tool(dir, [], { CHECK_FIXTURES_BASE: "HEAD" }).code, 1);
  assert.equal(tool(freshRepo(), [], { CHECK_FIXTURES_BASE: "HEAD" }).code, 0);
});

test("도구: 비교 지점의 이름이 옵션처럼 생겼거나 이상한 글자가 있으면 git에 넘기지 않는다", needsGit, () => {
  const dir = freshRepo();
  for (const bad of ["--output=owned.txt", "-p", "HEAD;echo", "HEAD HEAD", "HEAD..HEAD", "HEAD:test"]) {
    const r = tool(dir, [], { CHECK_FIXTURES_BASE: bad });
    assert.equal(r.code, 2, `${bad}\n${r.out}`);
    assert.match(r.out, /확인하지 못함/, bad);
  }
  assert.equal(fs.existsSync(path.join(dir, "owned.txt")), false);
});

test("도구: git을 찾지 못하면 '확인하지 못함'으로 끝난다", () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "check-fixtures-nogit-")));
  cleanup.push(dir);
  const empty = path.join(dir, "empty-path");
  fs.mkdirSync(empty);
  const env = { PATH: empty, Path: empty };
  const r = tool(dir, ["--base", "HEAD"], env);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /확인하지 못함/);
});
