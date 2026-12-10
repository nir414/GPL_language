// MCP 서버가 클라이언트(AI)에게 연결 시점에 건네는 사용 지침.
//
// initialize 응답의 `instructions` 필드로 나가므로, 도구 설명과 달리 **호출 전에** 읽힌다.
// 그래서 "도구를 어떻게 쓰나"가 아니라 "이 저장소에서 GPL 코드를 만질 때 지켜야 할 것"처럼
// 작업 시작 전에 알아야 할 규약을 담는다. 도구별 상세는 각 도구 description에 둔다.
//
// 길이 주의: 이 텍스트는 세션 내내 컨텍스트에 남는다. 규약과 근거만 남기고 예시는 최소로.

/**
 * GPL 소스를 새로 쓰거나 고칠 때의 문서화 주석 규약.
 * 확장(nir414.gpl-language-support)이 이 형식을 호버·자동완성·시그니처 도움말에 구조로 표시한다.
 * 형식 정의의 단일 출처는 확장의 src/language/documentation/docComment.ts.
 */
export const DOC_COMMENT_GUIDE = `## GPL 코드를 쓰거나 고칠 때 — 문서화 주석(Documentation Comment)

Module/Class/Sub/Function/Property는 물론 모듈·클래스 멤버 변수·상수까지, 선언을 새로 만들거나
시그니처를 바꾸면 선언 **바로 위**에 \`'\` 주석으로 문서화 주석을 남긴다. VS Code 확장이 이 형식을
인식해 호버·자동완성·시그니처 도움말에 구조로 표시한다.

\`\`\`gpl
' 값을 지정된 범위로 제한합니다.
'
' # Parameters
' - \`value\`: 제한할 값
' - \`min\`: 최솟값
' - \`max\`: 최댓값
'
' # Returns
' 범위가 적용된 값
'
' # Examples
' \`\`\`
' result = Clamp(120, 0, 100)
' \`\`\`
Public Function Clamp(value As Number, min As Number, max As Number) As Number
\`\`\`

- **설명은 항상**, \`# Parameters\`는 매개변수가 있을 때, \`# Returns\`는 반환값이 있을 때만 쓴다.
  \`# Examples\`는 사용법 설명이 실제로 도움이 될 때만(선택). Module/Class·변수·상수처럼 매개변수도
  반환값도 없는 선언은 설명(필요하면 \`# Remarks\`)만 쓴다.
- 매개변수 항목은 \`\`- \`이름\`: 설명\`\` 형식이고, 이름은 시그니처와 정확히 같아야 한다(대소문자 무시).
- 주석과 선언 사이에 **빈 줄을 두지 않는다** — 빈 줄이 있으면 그 선언에 붙지 않는다.
- 머리글은 \`# Parameters\` / \`# Returns\` / \`# Examples\` / \`# Remarks\`(한국어 \`# 매개변수\`·\`# 반환\`·
  \`# 예제\`·\`# 비고\`도 인식). 표에 없는 머리글(\`# Errors\` 등)을 써도 순서를 지켜 그대로 표시된다.
- 매개변수를 추가·삭제하면 문서화 주석도 함께 고친다(설명만 있고 항목이 빠진 주석은 오해를 만든다).
- **오버로드(같은 이름의 Sub/Function 여럿)는 주석을 통째로 복붙하지 않는다 — 공통 문서는 이름 단위로 공유하고,
  오버로드별 차이만 개별 문서화한다.** 가장 완전한 시그니처 하나에 전체 문서(설명·\`# Parameters\`·\`# Returns\`)를
  쓰고, 나머지 오버로드에는 차이 한 줄과 **그 오버로드에만 있는 매개변수** 항목만 쓴다(차이가 없으면 생략해도 된다).
  확장이 빠진 조각(공통 설명·같은 이름의 매개변수 설명·같은 반환 타입의 Returns)을 형제 오버로드 주석에서 채워
  출처와 함께 표시하고, \`'''\`·\`gpl.insertDocComment\` 골격도 형제가 이미 설명한 매개변수는 뺀다.
- 골격은 손으로 쓰지 않아도 된다: 편집기에서 선언 위에 \`'''\`를 입력하거나,
  \`extension_command('gpl.insertDocComment', { uri, line })\`로 만든다. 이미 주석이 있으면
  **빠진 항목만** 덧붙고 기존 설명은 보존된다.
- 기존 코드의 머리글 없는 평범한 주석은 그대로 두어도 된다(종전과 같이 표시된다). 손대는 김에
  형식을 맞추는 것은 좋지만, 무관한 파일을 일괄 변환하지는 않는다.`;

/** GPL 언어·제어기 동작의 근거를 어디서 확인하는지 — 기억이나 기존 코드 관용구로 추측하지 않게 한다. */
export const GPL_REFERENCE_GUIDE = `## GPL 언어·제어기 동작의 근거 — Brooks 공식 문서

- GPL 문법·내장 클래스/메서드(Move·Location·Profile·Robot·Thread 등)·콘솔 명령·DataID·오류 코드는 기억이나
  다른 언어 관습으로 추측하지 말고 Brooks GPL Dictionary
  (https://www2.brooksautomation.com/Controller_Software/Software_Reference/GPL_Dictionary/intro.htm)와
  같은 사이트의 Console Commands·PDB 페이지로 확인한 뒤 쓴다. 인자 의미·단위, Prerequisites·Remarks
  (파워·Attach 조건, 블로킹 여부), DataID Attr(\`NP\` 등)이 핵심이다. 보고·커밋에 근거 URL을 남긴다.
- 문서는 가설이고 실기 응답이 사실이다 — 어긋나면 실측을 따르고 차이를 기록한다.`;

/** 서버가 무엇이고 무엇을 하지 말아야 하는지 — 도구 호출 전에 알아야 할 최소 규칙. */
const SERVER_OVERVIEW = `Brooks/Precise Automation PA 제어기(GPL)를 **명령 콘솔**(ASCII, 기본 1402)로 조작하는 서버다.
제어기 채널은 번호가 아니라 이름으로 부른다 — 명령 콘솔(1402) · 런타임 콘솔(1403) · FTP(21).

- 제어기와의 통신은 **이 서버의 도구로만** 한다. PowerShell/Node/Python으로 원시 TCP 소켓을 직접 열지 않는다
  (명령 직렬화 큐도 모션 안전 게이트도 없어 사고로 이어진다).
- 명령의 성공/실패는 응답의 \`<STATUS>\`를 \`</STATUS>\`까지 읽고 판정한다 — 로그 파일·침묵 같은 간접 신호로 추정하지 않는다.
- \`start_project\`·\`continue_thread\`·\`step_thread\`·\`set_variable\`은 모션을 유발할 수 있다. 실기 연결로 보이면 실행 전에 사용자 확인을 받는다.
- \`start_project\`는 \`-compile\`을 붙여 보낸다(제어기의 Start는 스위치 없이는 컴파일하지 않고 옛 바이너리를 실행한다 —
  2026-09-10 실기 관측). 따라서 \`compile_project\` 직후 \`start_project\`를 연속으로 보내지 않는다(컴파일 중복).
- **연결 실패는 관측이고 제어기 장애는 판단이다.** 타임아웃이나 \`ECONNREFUSED\` 하나로 "제어기 다운/재시작 중"이나
  전원 재투입을 결론내지 않는다(2026-08-31: Unload 타임아웃 뒤 2.5분 거부 후 재부팅 없이 복귀). 응답의 \`outcome\`·\`controllerHealth\`·\`assessment.confidence\`를 그대로 읽고, \`unknown\`/\`unconfirmed\`면
  \`show_threads\`·\`controller_status\`로 관측한 뒤 판단하며, 확정할 수 없으면 사용자에게 실제 상태를 확인한다.
- **상태 변경 명령의 타임아웃은 실패가 아니라 결과 미확정(\`outcome:"unknown"\`)이다** — 제어기가 실행했을 수 있다.
  같은 명령을 곧바로 재전송하지 않고 \`recommendedAction\`을 따른다(\`outcome:"not-sent"\`면 다시 보내도 안전하다).
- **대상 프로젝트는 작업 시작 시 \`project_target\`으로 한 번 고정한다.** 그러면 이후 도구가 인자를 생략해도 같은
  대상을 쓴다. 배포/업로드는 \`deploy_project\`(확장 경유 — 명령 콘솔은 파일을 못 올린다)를 쓰고, 대상을 정할 수
  없으면 \`PROJECT_AMBIGUOUS\`와 후보 목록이 온다 — **사용자에게 프로젝트 선택 UI를 누르거나 파일을 열어 달라고
  요청하지 말고** 후보를 보여 주고 어느 것인지 물을 것. 어느 프로젝트가 쓰였는지는 \`project_target\`으로 확인한다.
- **flash 영구 저장(\`gpl.saveToFlash\`)은 AI 가 하지 않는다** — 되돌릴 수 없어 확장이 거부한다(\`AI_BLOCKED\`, 전송 안 됨).
  필요하면 사용자에게 요청한다. 배포/테스트는 \`/GPL\` 직접 업로드(\`deploy_project\`)로 한다.
- **같은 부팅에서 그룹(ProjectStart 없는 .gpr) Compile 뒤의 \`Unload\`는 명령 콘솔을 끊어 재부팅이 필요했다(6/6).**
  \`refused:"unload-after-group-compile"\`가 오면 사용자 동의를 받은 뒤에만 \`confirm:true\`로 보낸다.
  실행 불가 그룹은 Start 하지 않는다(\`PROJECT_NOT_RUNNABLE\`). 메모리 부족은 배포가 Unload 로 자동 회수한다(\`memoryRecovery\`) — 묻지 말 것.
- **창이 미연결(\`extension-disconnected\`)이면 사용자를 부르지 말고 \`connect_controller\`로 연결한다** — host 를 명시하고 \`expectSerial\`로 확인한다.
  인자 없는 \`gpl.controller.connect\`는 사람용 입력 상자라 \`extension_command\`로 부르지 않는다. 다른 창이 쥐고 있으면(\`CONSOLE_HELD_BY_OTHER_WINDOW\`) 뺏지 않는다.
- **존재하지 않는 명령(\`-714\`)은 표기를 바꿔 재시도하지 않는다.** 같은 명령은 서버가 캐시로 막고(\`sent:false\`),
  같은 계열에서 이미 없다고 확인된 표기는 \`relatedUnknownCommands\`로 알려 준다 — 레퍼런스를 확인하거나 구조화 도구를 쓸 것.
- **\`Stop <이름>\`은 쓰레드 이름 단위다.** \`Stop <project>\`는 동명 쓰레드 하나만 멈추고 다른 이름으로 띄운 쓰레드(\`LOG_SOCKET\` 등)는
  남아 Unload/Compile이 \`-750\`이 된다(2026-10-14 실측). 정지는 정지 확인을 내장한 \`stop_threads\`로 한다.
  영숫자·\`_\` 이외 문자가 든 이름(\`RWK[0]\` 등)은 Stop 이 \`-712\`로 거부해 이름별 전송을 건너뛴다.
  전체 정지가 의도일 때만 범위 없는 \`stop_threads()\`(\`Stop -all\`)를 명시한다. 자동으로 범위를 넓히지 않는다.
  STATUS 0/\`-752\`는 접수이지 완료가 아니다.
- **받은 결과를 재확인하지 않는다.** 응답에 \`next:"none"\`이 있으면(배포 완료 등) \`operation_status\` 재조회·\`Show Memory\` 같은 확인 없이
  다음 단계로 간다(재조회는 \`redundant:true\`로 짧게 끝난다). 기다릴 일은 폴링이 아니라 \`wait_operation\`(작업 완료)·
  \`runtime_console_read\`(\`untilPattern\`/\`waitMs\`, 런타임 콘솔 출력) **한 번**으로 끝낸다. /GPL 잔존 프로젝트는 \`list_remote_projects\`로 보고, 지우는 것은 사용자 동의를 받은 뒤
  \`clear_remote_folder\`(먼저 confirm 없이 목록 → 동의 → \`confirm:true\`, flash 는 \`AI_BLOCKED\`)로 한다.`;

/** initialize 응답의 instructions 본문. */
export const SERVER_INSTRUCTIONS = `${SERVER_OVERVIEW}\n\n${GPL_REFERENCE_GUIDE}\n\n${DOC_COMMENT_GUIDE}`;
