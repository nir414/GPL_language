import test from 'node:test';
import assert from 'node:assert/strict';
import { DOC_COMMENT_GUIDE, GPL_REFERENCE_GUIDE, SERVER_INSTRUCTIONS } from '../src/guidelines.js';

// initialize 응답의 instructions로 나가는 지침 — 규약의 핵심 항목이 빠지면 AI가 형식을 지킬 근거를 잃는다.
// (실제 전달 경로는 index.js의 McpServer instructions + gpl://guidelines/doc-comment 리소스)

test('문서화 주석 규약: 형식의 핵심 요소가 모두 들어 있다', () => {
  for (const needle of ['# Parameters', '# Returns', '# Examples', '# Remarks']) {
    assert.ok(DOC_COMMENT_GUIDE.includes(needle), `${needle} 누락`);
  }
  // 예시 코드 블록(그대로 베껴 쓸 수 있어야 한다)
  assert.match(DOC_COMMENT_GUIDE, /Public Function Clamp\(/);
  assert.match(DOC_COMMENT_GUIDE, /- `value`: 제한할 값/);
});

test('문서화 주석 규약: 사용 조건과 함정을 명시한다', () => {
  assert.ok(DOC_COMMENT_GUIDE.includes('설명은 항상'), '설명 필수 규칙 누락');
  assert.ok(DOC_COMMENT_GUIDE.includes('빈 줄을 두지 않는다'), '주석-선언 사이 빈 줄 규칙 누락');
  assert.ok(/매개변수를 추가·삭제하면/.test(DOC_COMMENT_GUIDE), '시그니처 변경 시 갱신 규칙 누락');
});

test('문서화 주석 규약: 골격 생성 경로를 알려 준다', () => {
  assert.ok(DOC_COMMENT_GUIDE.includes("'''"), "''' 트리거 누락");
  assert.ok(DOC_COMMENT_GUIDE.includes('gpl.insertDocComment'), '명령 ID 누락');
});

test('중첩 백틱을 이스케이프가 아니라 이중 백틱으로 감싼다(마크다운 깨짐 방지)', () => {
  assert.ok(!DOC_COMMENT_GUIDE.includes('\\`'), '백슬래시로 이스케이프된 백틱이 남아 있다');
  assert.ok(DOC_COMMENT_GUIDE.includes('``- `이름`: 설명``'), '매개변수 항목 형식 설명 누락');
});

test('SERVER_INSTRUCTIONS: 제어기 안전 규칙과 코딩 규약을 함께 담는다', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes('</STATUS>'), 'STATUS 판정 규칙 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('원시 TCP'), '원시 소켓 금지 규칙 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes(DOC_COMMENT_GUIDE), '문서화 주석 규약이 포함되지 않았다');
  // 세션 내내 컨텍스트에 남는 텍스트 — 비대해지지 않게 상한을 둔다.
  // 2026-10-14: 재확인 금지·대기 도구 규칙 1건 추가로 4000 → 4300 (규칙을 더 넣을 때는 기존 규칙을 줄여 상한 안에 둘 것).
  // 2026-10-27: 사용자 지시로 GPL 근거(Brooks 공식 문서) 절을 새로 넣어 4300 → 4900.
  // 2026-12-10: 창 연결(connect_controller) 규칙 1건 추가로 4900 → 5100.
  assert.ok(SERVER_INSTRUCTIONS.length < 5100, `instructions가 너무 길다(${SERVER_INSTRUCTIONS.length}자)`);
});

test('SERVER_INSTRUCTIONS: GPL 근거를 Brooks 공식 문서로 확인하라는 절이 들어 있다 (2026-10-27)', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes(GPL_REFERENCE_GUIDE), 'GPL 근거 절이 포함되지 않았다');
  assert.ok(GPL_REFERENCE_GUIDE.includes('GPL_Dictionary/intro.htm'), 'GPL Dictionary 루트 URL 누락');
  assert.ok(GPL_REFERENCE_GUIDE.includes('Prerequisites'), 'Prerequisites 확인 항목 누락');
  assert.ok(GPL_REFERENCE_GUIDE.includes('실기 응답이 사실'), '문서=가설 규칙 누락');
});

test('SERVER_INSTRUCTIONS: 재확인 금지와 대기 도구를 안내한다(§1-EP)', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes('next:"none"'), 'next:"none" 규칙 누락');
  for (const t of ['wait_operation', 'runtime_console_read', 'list_remote_projects']) {
    assert.ok(SERVER_INSTRUCTIONS.includes(t), `${t} 안내 누락`);
  }
});

test('SERVER_INSTRUCTIONS: 자동화 대상 고정·UI 요청 금지·명령 추측 금지 규칙이 들어 있다 (2026-08-31)', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes('project_target'), '대상 고정 규칙 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('deploy_project'), '배포 경로 안내 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('PROJECT_AMBIGUOUS'), '애매함 응답 안내 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('파일을 열어 달라고'), 'UI 개입 요청 금지 규칙 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('relatedUnknownCommands'), '-714 추측 금지 규칙 누락');
});

test('SERVER_INSTRUCTIONS: Stop 범위(쓰레드 이름)와 stop_threads 안내가 들어 있다 (2026-10-14)', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes('쓰레드 이름 단위'), 'Stop 범위 규칙 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('stop_threads'), '정지 도구 안내 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('-750'), '-750 원인 안내 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('접수이지 완료가 아니다'), '접수≠완료 규칙 누락');
});

test('SERVER_INSTRUCTIONS: 연결 실패를 제어기 장애로 단정하지 말라는 규칙이 들어 있다 (2026-08-31)', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes('연결 실패는 관측이고 제어기 장애는 판단이다'), '관측/판단 분리 규칙 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('전원 재투입을 결론내지 않는다'), '강한 권고 금지 규칙 누락');
  assert.ok(/outcome:"unknown"/.test(SERVER_INSTRUCTIONS), '결과 미확정 규칙 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('곧바로 재전송하지 않고'), '중복 전송 금지 규칙 누락');
});

test('SERVER_INSTRUCTIONS: 미연결 창은 connect_controller 로 연결하고 인자 없는 connect 는 쓰지 않는다 (2026-12-10)', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes('connect_controller'), 'connect_controller 안내 누락');
  assert.ok(SERVER_INSTRUCTIONS.includes('CONSOLE_HELD_BY_OTHER_WINDOW'), '점유 창 규칙 누락');
  assert.ok(/인자 없는 `gpl\.controller\.connect`/.test(SERVER_INSTRUCTIONS), '인자 없는 connect 경고 누락');
});
