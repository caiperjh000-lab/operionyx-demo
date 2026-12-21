#!/usr/bin/env node
// 적어 준 출력을 그대로 내는 가짜 Claude. 이어 가던 대화가 사라졌을 때의 처리를 시험할 때 쓴다 (test/session-retry.test.js).
//
// FAKE_STEPS : 단계 목록이 든 JSON 파일. 불릴 때마다 차례로 하나씩 쓴다.
//              단계 = { "out": [표준 출력에 한 줄씩 낼 값...], "stderr": "오류 출력", "exit": 끝나는 값 }
//              "write": { "파일 이름": "내용" } 답하기 전에 작업 폴더에 파일을 쓴다
//              "commit": true이면 그다음 작업 폴더의 변경을 git에 커밋한다
//              "wait": true이면 FAKE_GO 파일이 생길 때까지 답하지 않는다 (일하는 도중을 흉내 낸다. 그래도 30초 뒤에는 스스로 끝난다)
//              "early": [값...] 기다리기 전에 먼저 낼 줄들 (일하는 도중에 나오는 진행 기록을 흉내 낸다)
// FAKE_CALLS : 불릴 때마다 받은 --resume 값을 한 줄씩 적는 파일 (없으면 null)
// FAKE_INPUT : (선택) 불릴 때마다 표준 입력으로 받은 글을 JSON 문자열로 한 줄씩 적는 파일
// FAKE_ENV   : (선택) 불릴 때마다 받은 환경변수 가운데 역할마다 다르게 주는 것을 한 줄씩 적는 파일
//
// 윈도우에서는 스크립트를 바로 실행할 수 없어서, 시험이 이것을 실행 파일(.exe)로 묶어 쓴다.
const fs = require("fs");

const args = process.argv.slice(2);
const streamIn = args.includes("--input-format");

let answered = false;
let input = "";
function answer() {
  if (answered) return;
  answered = true;
  const file = process.env.FAKE_CALLS;
  const n = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").length : 0;
  fs.appendFileSync(file, JSON.stringify(args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null) + "\n");
  if (process.env.FAKE_INPUT) fs.appendFileSync(process.env.FAKE_INPUT, JSON.stringify(input) + "\n");
  if (process.env.FAKE_ENV) fs.appendFileSync(process.env.FAKE_ENV, JSON.stringify({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }) + "\n");
  const step = JSON.parse(fs.readFileSync(process.env.FAKE_STEPS, "utf8"))[n] || { stderr: "(단계 없음)", exit: 9 };
  for (const ev of step.early || []) fs.writeSync(1, JSON.stringify(ev) + "\n");
  if (step.wait && !fs.existsSync(process.env.FAKE_GO)) {
    const until = Date.now() + 30_000;
    const timer = setInterval(() => {
      if (Date.now() > until) process.exit(8);
      if (!fs.existsSync(process.env.FAKE_GO)) return;
      clearInterval(timer);
      finish(step);
    }, 20);
    return;
  }
  finish(step);
}

function finish(step) {
  for (const [name, text] of Object.entries(step.write || {})) fs.writeFileSync(name, text);
  if (step.commit) for (const a of [["add", "-A"], ["commit", "-q", "-m", "fake"]]) require("child_process").execFileSync("git", a, { stdio: "ignore", windowsHide: true });
  for (const ev of step.out || []) fs.writeSync(1, JSON.stringify(ev) + "\n");
  if (step.stderr) fs.writeSync(2, step.stderr + "\n");
  process.exit(step.exit || 0);
}

// stream-json 입력이면 첫 줄을 받자마자 답한다. 봇은 결과가 나올 때까지 표준 입력을 열어 둔다.
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  input += d;
  if (streamIn && d.includes("\n")) answer();
});
process.stdin.on("end", answer);
