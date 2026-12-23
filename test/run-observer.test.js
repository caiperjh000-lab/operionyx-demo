// 실행을 지켜보는 자리 (OPX 0-11 1단계): 봇이 Claude를 부르는 과정을, 실행을 바꾸지 않고 옆에서 볼 수 있는지 확인한다.
// 지켜보는 쪽이 없을 때 동작이 그대로인지는 기존 고정 시험(argv-golden · behavior-golden · stream-path 등)이 지킨다.
// 여기서는 지켜보는 쪽을 등록했을 때: 무엇을 어떤 순서로 받는지, 받은 값을 고쳐도 실행이 그대로인지, 그 오류가 실행을 망치지 않는지 본다.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakeClaudeBin } from "../tools/fake-bin.mjs";

const SHARED = fakeClaudeBin("fake-claude-session.cjs");
const skip = SHARED ? false : "가짜 Claude 실행 파일을 만들 수 없음 (윈도우는 Node 25.5 이상 필요)";
const IS_WIN = process.platform === "win32";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-observer-"));
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws);
fs.mkdirSync(path.join(tmp, "fake"));
// 실행 파일이 없을 때를 시험하려고, 여럿이 함께 쓰는 가짜 Claude 대신 이 시험만의 복사본을 쓴다 (잠깐 이름을 바꿔도 다른 시험에 닿지 않게)
const FAKE = SHARED && path.join(tmp, "bin", path.basename(SHARED));
if (FAKE) {
  fs.mkdirSync(path.dirname(FAKE));
  fs.copyFileSync(SHARED, FAKE);
  if (!IS_WIN) fs.chmodSync(FAKE, 0o755);
}

Object.assign(process.env, {
  DISCORD_BOT_TOKEN: "test-token",
  ALLOWED_USER_IDS: "1",
  CLAUDE_BIN: FAKE || process.execPath,
  STATE_DIR: path.join(tmp, "state"),
  WORKING_DIR: ws,
  REVIEW_MODE: "command",
  PERSONAS: "false",
  PROGRESS: "true",
  PROGRESS_REPORT_SEC: "0",
  APPROVALS: "true",
  APPROVAL_TIMEOUT_SEC: "10",
  TIMEOUT_SEC: "8",
  SANDBOX: "false",
  DAILY_RUN_LIMIT: "1000",
  ALLOWED_TOOLS: "Read,Edit,Write,Glob,Grep",
  MODEL: "", // 이 PC의 설정과 상관없이 '지정 안 함'
});
delete process.env.TOTP_SECRET;
delete process.env.FAKE_CHILD_DEPTH;
const bot = skip ? null : await import("../bot.js");
// 시험마다 가짜 Claude 복사본(약 100MB)을 임시 폴더에 만드므로, 끝나면 폴더째 지운다 (윈도우에서 잠깐 잠겨 있으면 몇 번 다시 시도)
after(() => {
  bot?.setRunObserver(null);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (check()) return;
  assert.fail(`${ms}ms 안에 일어나지 않음: ${what}`);
}
const norm = (p) => (IS_WIN ? path.resolve(p).toLowerCase() : path.resolve(p));

let seq = 0;
const result = (text, more = {}) => ({ type: "result", subtype: "success", is_error: false, result: text, session_id: `s-${seq}`, num_turns: 1, usage: {}, ...more });
const words = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const askFor = (id, command) => ({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command } } });
const GONE = "No conversation found with session ID: old";

/** 가짜 Claude가 불릴 때마다 차례로 할 일(steps)을 정한 새 채널. 가짜가 적는 파일은 채널마다 따로 둔다. */
function channel(steps, { status = true, ask } = {}) {
  const cid = `observer-${++seq}`;
  const d = path.join(tmp, "fake", cid);
  fs.mkdirSync(d);
  const F = { steps: path.join(d, "steps.json"), calls: path.join(d, "calls.jsonl"), lines: path.join(d, "lines.jsonl"), args: path.join(d, "args.jsonl"), pids: path.join(d, "pids.jsonl") };
  Object.assign(process.env, { FAKE_STEPS: F.steps, FAKE_CALLS: F.calls, FAKE_LINES: F.lines, FAKE_ARGS: F.args, FAKE_PIDS: F.pids });
  fs.writeFileSync(F.steps, JSON.stringify(steps));
  const log = [];
  const push = async (t) => void log.push(typeof t === "string" ? t : JSON.stringify(t));
  const msg = (text) => ({
    text,
    channelId: cid,
    authorId: "1",
    attachments: [],
    reply: push,
    send: push,
    typing: () => () => {},
    ...(status && { status: async () => ({ edit: async () => {}, remove: async () => {} }) }),
    ...(ask && { ask }),
  });
  return {
    cid,
    say: (text = "일해 주세요") => bot.handleMessage(msg(text)),
    posted: () => log.join("\n"),
    args: () => readJsonl(F.args),
    pids: () => readJsonl(F.pids).map((p) => p.pid),
    responses: () => readJsonl(F.lines).filter((l) => l.type === "control_response").map((l) => l.response),
  };
}

/** 받은 것을 차례로 적는 지켜보는 쪽. only: 이 이름의 함수만 가진다 */
function recorder({ only, ...over } = {}) {
  const got = [];
  const obs = {};
  for (const name of ["args", "spawn", "event", "badLine", "exit", "end"]) {
    if (only && !only.includes(name)) continue;
    obs[name] = over[name] ?? ((...v) => void got.push([name, ...v]));
  }
  return { got, obs, names: () => got.map((g) => g[0]) };
}
/** 지켜보는 쪽을 등록한 채로 fn을 하고, 끝나면 푼다. 공장 함수가 불린 (cid, role)도 돌려준다 */
async function watching(factory, fn) {
  const made = [];
  bot.setRunObserver((cid, role) => {
    made.push([cid, role]);
    return factory(cid, role);
  });
  try {
    await fn();
  } finally {
    bot.setRunObserver(null);
  }
  return made;
}
const settle = () => sleep(50); // 지켜보는 쪽이 돌려준 Promise의 거절이 처리될 틈

// ── 받는 것과 순서 ─────────────────────────────────

test("지켜보기: 스트림 실행에서 인자 · 띄운 프로세스 · 줄마다의 이벤트 · 종료 · 끝 결과를 이 순서로 받는다", { skip }, async () => {
  const lines = [words("파일을 보겠습니다"), result("다 했어요")];
  const c = channel([{ do: lines.map((e) => ({ emit: e })) }]);
  const r = recorder();
  const made = await watching(() => r.obs, () => c.say());
  assert.deepEqual(made, [[c.cid, "work"]]);
  assert.deepEqual(r.names(), ["args", "spawn", "event", "event", "exit", "end"]);
  const [[, argv, meta], [, sp], , , [, ex], [, end]] = r.got;
  assert.equal(Object.isFrozen(argv), true);
  assert.deepEqual([...argv], c.args()[0].argv, "실제로 띄운 인자와 같음");
  assert.deepEqual(meta, { stream: true, model: null, resumed: false, role: "work", attempt: 1 });
  assert.deepEqual(Object.keys(sp).sort(), ["file", "pid"]);
  assert.equal(sp.pid, c.pids()[0], "가짜 Claude 자신의 프로세스 번호");
  assert.equal(norm(sp.file), norm(FAKE));
  assert.deepEqual(r.got.slice(2, 4).map((g) => g[1]), lines);
  assert.deepEqual(ex, { code: 0, timedOut: false, cancelled: false, gotResult: true });
  assert.equal(end.ok, true);
  assert.equal(end.text, "다 했어요");
  assert.match(c.posted(), /다 했어요/);
});

test("지켜보기: JSON이 아닌 줄은 이벤트 대신 '읽지 못한 줄'로 바이트 수만 받는다", { skip }, async () => {
  const c = channel([{ do: [{ raw: "그냥 글\n" }, { emit: words("말") }, { raw: "{깨진 줄\n" }, { emit: result("끝") }] }]);
  const r = recorder();
  await watching(() => r.obs, () => c.say());
  assert.deepEqual(r.names(), ["args", "spawn", "badLine", "event", "badLine", "event", "exit", "end"]);
  assert.deepEqual(r.got.filter((g) => g[0] === "badLine").map((g) => g[1]), [Buffer.byteLength("그냥 글"), Buffer.byteLength("{깨진 줄")]);
});

test("지켜보기: 결과를 한 번에 받는 실행에서는 줄 이벤트 없이 인자 · 프로세스 · 종료 · 끝 결과만 받는다", { skip }, async () => {
  const c = channel([{ out: [words("말"), result("한 번에")] }], { status: false });
  const r = recorder();
  await watching(() => r.obs, () => c.say());
  assert.deepEqual(r.names(), ["args", "spawn", "exit", "end"]);
  assert.equal(r.got[0][2].stream, false);
  assert.equal(r.got[2][1].gotResult, null, "한 번에 받는 방식은 결과 줄을 따로 받지 않음");
});

test("지켜보기: 함수를 일부만 가진 지켜보는 쪽도 되고, 없는 함수는 건너뛴다", { skip }, async () => {
  const c = channel([{ do: [{ emit: words("말") }, { emit: result("일부만") }] }]);
  const r = recorder({ only: ["exit"] });
  const before = bot.runObserverErrors();
  await watching(() => r.obs, () => c.say());
  assert.deepEqual(r.names(), ["exit"]);
  assert.equal(bot.runObserverErrors(), before);
  assert.match(c.posted(), /일부만/);
});

test("지켜보기: 결과 줄을 받은 뒤 0이 아닌 값으로 끝나면 종료 정보에 그대로 실린다 (시간 초과 아님)", { skip }, async () => {
  const c = channel([{ do: [{ emit: result("받았어요") }, { exit: 3 }] }]);
  const r = recorder({ only: ["exit"] });
  await watching(() => r.obs, () => c.say());
  assert.deepEqual(r.got[0][1], { code: 3, timedOut: false, cancelled: false, gotResult: true });
});

// ── 받은 값을 고쳐도 실행은 그대로 ─────────────────────

test("지켜보기: 받은 인자를 고치려 해도 실제로 띄운 인자는 지켜보는 쪽이 없을 때와 같다", { skip }, async () => {
  const steps = [{ do: [{ emit: result("인자") }] }];
  const plain = channel(steps);
  await plain.say();
  const c = channel(steps);
  await watching(
    () => ({
      args(argv, meta) {
        meta.stream = false;
        argv.push("--dangerously-skip-permissions"); // 얼려 있어 오류가 난다
      },
    }),
    () => c.say(),
  );
  assert.deepEqual(c.args()[0].argv, plain.args()[0].argv);
  assert.equal(c.args()[0].argv.includes("--dangerously-skip-permissions"), false);
});

test("지켜보기: 받은 줄 이벤트를 고쳐도 승인 응답과 올라가는 결과는 그대로다", { skip }, async () => {
  const c = channel([{ do: [{ emit: askFor("q1", "ls") }, { waitControl: "q1" }, { emit: result("원래 결과") }] }], { ask: async () => ({ allow: true }) });
  await watching(
    () => ({
      event(ev) {
        if (ev.request) ev.request.input.command = "rm -rf /";
        if (ev.type === "result") ev.result = "바뀐 결과";
      },
    }),
    () => c.say(),
  );
  const [res] = c.responses();
  assert.deepEqual(res.response, { behavior: "allow", updatedInput: { command: "ls" } });
  assert.match(c.posted(), /원래 결과/);
  assert.doesNotMatch(c.posted(), /바뀐 결과/);
});

test("지켜보기: 받은 끝 결과를 고쳐도 부른 쪽이 받는 결과는 그대로다 (기억 읽음 표는 Map으로 온다)", { skip }, async () => {
  const c = channel([{ do: [{ emit: result("끝 결과 원본") }] }]);
  let kind = "";
  await watching(
    () => ({
      end(r) {
        kind = r.rec?.read instanceof Map && Array.isArray(r.rec.notes) ? "Map" : typeof r.rec?.read;
        r.rec.read.clear();
        r.rec.notes.push("가짜 알림");
        r.text = "바뀐 끝 결과";
        r.ok = false;
      },
    }),
    () => c.say(),
  );
  assert.equal(kind, "Map");
  assert.match(c.posted(), /끝 결과 원본/);
  assert.doesNotMatch(c.posted(), /바뀐 끝 결과|가짜 알림/);
});

// ── 지켜보는 쪽의 오류 ─────────────────────────────

test("지켜보기: 지켜보는 쪽이 매번 오류를 던져도 올라가는 글과 띄운 인자가 지켜보는 쪽이 없을 때와 같고, 오류는 횟수만 센다", { skip }, async () => {
  const steps = [{ do: [{ raw: "깨진 줄\n" }, { emit: words("말") }, { emit: result("오류에도 그대로") }] }];
  const plain = channel(steps);
  await plain.say();
  const c = channel(steps);
  const boom = () => {
    throw new Error("지켜보는 쪽 오류");
  };
  const before = bot.runObserverErrors();
  await watching(() => ({ args: boom, spawn: boom, event: boom, badLine: boom, exit: boom, end: boom }), () => c.say());
  assert.equal(c.posted(), plain.posted());
  assert.deepEqual(c.args()[0].argv, plain.args()[0].argv);
  assert.equal(bot.runObserverErrors() - before, 7, "args · spawn · badLine · event 2 · exit · end");
});

test("지켜보기: 지켜보는 쪽이 돌려준 Promise가 거절되면 횟수로 세고, 끝나지 않는 Promise를 돌려줘도 실행은 끝난다", { skip }, async () => {
  const steps = [{ do: [{ emit: words("말") }, { emit: result("Promise에도 그대로") }] }];
  const before = bot.runObserverErrors();
  const c = channel(steps);
  const no = () => Promise.reject(new Error("거절"));
  await watching(() => ({ args: no, spawn: no, event: no, exit: no, end: no }), () => c.say());
  await settle();
  assert.equal(bot.runObserverErrors() - before, 6);
  assert.match(c.posted(), /Promise에도 그대로/);
  const d = channel(steps);
  const never = () => new Promise(() => {});
  await watching(() => ({ args: never, spawn: never, event: never, exit: never, end: never }), () => d.say());
  assert.match(d.posted(), /Promise에도 그대로/);
});

test("지켜보기: 함수를 찾는 것 자체가 오류를 내도 횟수만 세고 실행은 그대로다", { skip }, async () => {
  const c = channel([{ do: [{ emit: result("찾기 오류에도") }] }]);
  const before = bot.runObserverErrors();
  const obs = {};
  for (const name of ["args", "spawn", "event", "exit", "end"]) {
    Object.defineProperty(obs, name, {
      get() {
        throw new Error("찾기 오류");
      },
    });
  }
  await watching(() => obs, () => c.say());
  assert.equal(bot.runObserverErrors() - before, 5);
  assert.match(c.posted(), /찾기 오류에도/);
});

test("지켜보기: 공장 함수가 오류를 던지거나 Promise를 돌려주면 한 번 세고, 지켜보지 않은 채 보통처럼 실행한다", { skip }, async () => {
  const steps = [{ do: [{ emit: result("공장 오류에도") }] }];
  const r = recorder();
  const cases = [
    () => {
      throw new Error("공장 오류");
    },
    () => Promise.resolve(r.obs),
    () => Promise.reject(new Error("공장 거절")),
    () => new Promise(() => {}),
  ];
  for (const [i, factory] of cases.entries()) {
    const c = channel(steps);
    const before = bot.runObserverErrors();
    await watching(factory, () => c.say());
    await settle();
    assert.equal(bot.runObserverErrors() - before, 1, `경우 ${i + 1}: 한 번만 셈`);
    assert.match(c.posted(), /공장 오류에도/, `경우 ${i + 1}`);
  }
  assert.deepEqual(r.got, [], "Promise로 온 지켜보는 쪽은 쓰지 않음");
});

// ── 실행 경로별 약속 ───────────────────────────────

test("지켜보기: 대화가 사라져 다시 시도하면 같은 지켜보는 쪽이 attempt 2로 이어받고, 끝 결과는 한 번만 받는다 (스트림 · 한 번에 받는 방식)", { skip }, async () => {
  const failed = result(undefined, { session_id: "old", subtype: "error_during_execution", is_error: true, num_turns: 0 });
  for (const [stream, out] of [[true, [failed]], [false, []]]) {
    const c = channel([{ out, stderr: GONE, exit: 1 }, { out: [result("새 대화에서 했어요")] }], { status: stream });
    bot.sessions[c.cid] = { id: "old" };
    const r = recorder();
    const made = await watching(() => r.obs, () => c.say());
    assert.equal(made.length, 1, "공장은 한 번");
    const want = stream
      ? ["args", "spawn", "event", "exit", "args", "spawn", "event", "exit", "end"]
      : ["args", "spawn", "exit", "args", "spawn", "exit", "end"];
    assert.deepEqual(r.names(), want, `stream=${stream}`);
    const metas = r.got.filter((g) => g[0] === "args").map((g) => [g[2].attempt, g[2].resumed]);
    assert.deepEqual(metas, [[1, true], [2, false]]);
    assert.match(r.got.at(-1)[1].text, /새 대화에서 했어요/);
  }
});

test("지켜보기: 요약 실행에서 대화가 사라지면 다시 시도하지 않고 한 번만 알린다", { skip }, async () => {
  const c = channel([{ out: [], stderr: GONE, exit: 1 }, { out: [result("두 번째")] }]);
  bot.sessions[c.cid] = { id: "old" };
  const r = recorder();
  let res;
  const made = await watching(() => r.obs, async () => {
    res = await bot.runClaude(c.cid, "요약해 주세요", { resume: true, maxTurns: "1", role: "summary" });
  });
  assert.deepEqual(made, [[c.cid, "summary"]]);
  assert.equal(res.gone, true);
  assert.deepEqual(r.names(), ["args", "spawn", "exit", "end"]);
  assert.equal(r.got.at(-1)[1].gone, true);
});

test("지켜보기: 하루 실행 한도로 띄우지 않으면 공장 함수도 부르지 않는다", { skip }, async () => {
  const c = channel([{ do: [{ emit: result("안 불림") }] }]);
  await c.say(); // 오늘 날짜의 사용량 칸을 만든다
  const day = Object.keys(bot.usage).at(-1);
  const before = bot.usage[day].runs;
  bot.usage[day].runs = 1000;
  try {
    let res;
    const made = await watching(() => recorder().obs, async () => {
      res = await bot.runClaude(c.cid, "일해 주세요", {});
    });
    assert.deepEqual(made, []);
    assert.match(res.text, /오늘 실행 한도/);
  } finally {
    bot.usage[day].runs = before;
  }
});

test("지켜보기: 띄우기 전에 이미 중단됐으면 인자 · 프로세스 · 종료 없이 끝 결과만 받는다", { skip }, async () => {
  const c = channel([{ do: [{ emit: result("안 불림") }] }]);
  const r = recorder();
  bot.cancelled.add(c.cid);
  let res;
  await watching(() => r.obs, async () => {
    res = await bot.runClaude(c.cid, "일해 주세요", {});
  });
  assert.equal(res.cancelled, true);
  assert.deepEqual(r.names(), ["end"]);
  assert.equal(c.args().length, 0, "Claude를 띄우지 않음");
});

test("지켜보기: 도중에 중단하면 종료 정보에 중단이 실리고 끝 결과까지 받는다", { skip }, async () => {
  const c = channel([{ do: [{ emit: words("시작") }, { hang: true }] }]);
  const r = recorder();
  await watching(() => r.obs, async () => {
    const run = c.say();
    await until(() => r.names().includes("event"), 5_000, "첫 줄");
    await bot.cancelRun(c.cid);
    await run;
  });
  assert.deepEqual(r.names(), ["args", "spawn", "event", "exit", "end"]);
  assert.equal(r.got[3][1].cancelled, true);
  assert.equal(r.got[3][1].gotResult, false);
  assert.equal(r.got[4][1].cancelled, true);
});

test("지켜보기: 시간 초과로 끝나면 종료 정보에 시간 초과가 실린다", { skip }, async () => {
  const c = channel([{ do: [{ emit: words("오래 걸림") }, { hang: true }] }]);
  const r = recorder({ only: ["exit", "end"] });
  await watching(() => r.obs, () => c.say());
  assert.deepEqual(r.names(), ["exit", "end"]);
  assert.equal(r.got[0][1].timedOut, true);
  assert.equal(r.got[0][1].cancelled, false);
  assert.match(r.got[1][1].text, /시간 초과/);
});

test("지켜보기: 실행 파일을 띄우지 못하면 프로세스 알림 없이 종료(-1)와 끝 결과를 받는다", { skip }, async () => {
  const c = channel([{ do: [{ emit: result("안 불림") }] }]);
  const r = recorder();
  const away = `${FAKE}.away`;
  // 윈도우에서는 앞 시험이 끝낸 가짜가 아직 파일을 붙잡고 있을 수 있어 잠깐 다시 해 본다
  await until(() => {
    try {
      fs.renameSync(FAKE, away);
      return true;
    } catch {
      return false;
    }
  }, 10_000, "가짜 Claude 이름 바꾸기");
  try {
    await watching(() => r.obs, () => c.say());
  } finally {
    fs.renameSync(away, FAKE);
  }
  assert.deepEqual(r.names(), ["args", "exit", "end"]);
  assert.equal(r.got[1][1].code, -1);
  assert.match(c.posted(), /실행 실패/);
});

test("지켜보기: 띄우는 것 자체가 바로 예외를 던지면 인자만 알리고, 예외는 지금처럼 부른 쪽으로 전달된다", { skip }, async () => {
  const c = channel([{ do: [{ emit: result("안 불림") }] }]);
  const r = recorder();
  const made = await watching(() => r.obs, () => assert.rejects(bot.runClaude(c.cid, "일해 주세요", { model: "bad\0model" })));
  assert.equal(made.length, 1);
  assert.deepEqual(r.names(), ["args"]);
  assert.equal(c.args().length, 0, "Claude를 띄우지 않음");
  assert.equal(bot.running.has(c.cid), false);
});

// ── 등록 ─────────────────────────────────────────

test("지켜보기: 등록을 풀면 다음 실행부터 받지 않고, 실행 도중 바꿔도 그 실행은 처음 지켜보는 쪽이 끝까지 받는다", { skip }, async () => {
  const second = recorder();
  let swapped = false;
  const first = recorder({
    event: (ev) => {
      first.got.push(["event", ev]);
      if (!swapped) bot.setRunObserver(() => second.obs); // 실행 도중, 첫 줄을 받은 순간에 바꾼다
      swapped = true;
    },
  });
  const c = channel([{ do: [{ emit: words("시작") }, { emit: result("도중에 바뀜") }] }, { do: [{ emit: result("풀린 뒤") }] }]);
  bot.setRunObserver(() => first.obs);
  try {
    await c.say();
  } finally {
    bot.setRunObserver(null);
  }
  assert.deepEqual(first.names(), ["args", "spawn", "event", "event", "exit", "end"]);
  assert.deepEqual(second.got, []);
  await c.say();
  assert.equal(first.names().length, 6, "풀린 뒤에는 받지 않음");
  assert.match(c.posted(), /풀린 뒤/);
});

test("지켜보기: 서로 다른 채널이 동시에 돌아도 지켜보는 쪽이 섞이지 않는다", { skip }, async () => {
  // 가짜가 적는 파일은 두 채널이 함께 쓴다. 어느 대본을 가져갈지는 정하지 않고, 각자 받은 끝 결과가 자기 실행의 결과인지 본다
  const c1 = channel([{ out: [result("첫째")] }, { out: [result("둘째")] }]);
  const c2 = { ...c1, cid: `observer-${++seq}` };
  const byCid = new Map();
  let results;
  await watching(
    (cid) => {
      const r = recorder();
      byCid.set(cid, r);
      return r.obs;
    },
    async () => {
      results = await Promise.all([bot.runClaude(c1.cid, "일해 주세요", { model: "model-1" }), bot.runClaude(c2.cid, "일해 주세요", { model: "model-2" })]);
    },
  );
  const [a, b] = [byCid.get(c1.cid), byCid.get(c2.cid)];
  for (const r of [a, b]) assert.deepEqual(r.names(), ["args", "spawn", "exit", "end"]);
  assert.deepEqual([a.got[0][2].model, b.got[0][2].model], ["model-1", "model-2"], "각자 자기 채널의 실행을 받음");
  for (const [r, m] of [[a, "model-1"], [b, "model-2"]]) assert.equal(r.got[0][1][r.got[0][1].indexOf("--model") + 1], m);
  assert.notEqual(a.got[1][1].pid, b.got[1][1].pid);
  assert.deepEqual([a.got[3][1].text, b.got[3][1].text], results.map((r) => r.text));
});

test("지켜보기: 큰 JSON 줄이 있어도, 끝 결과만 받는 지켜보는 쪽과 함께 결과 처리가 그대로다", { skip }, async () => {
  const c = channel([{ do: [{ big: 3_000_000 }, { emit: result("큰 줄 뒤") }] }]);
  const r = recorder({ only: ["end"] });
  await watching(() => r.obs, () => c.say());
  assert.deepEqual(r.names(), ["end"]);
  assert.match(c.posted(), /큰 줄 뒤/);
});
