// 요청 경로·주소 판정의 순수 규칙(2026-11-13, inbox 11-05/11-10/11-11) — 파일·소켓·MCP SDK 없음.
//
// 왜: index.js 는 이미 3000줄이라 판정 로직을 거기 더 쌓지 않는다. 여기서는 (1) 전송하지 못한 실패의 원인 상태 이름,
// (2) 세션 대상의 창 고르기와 "엉뚱한 창을 읽었다" 경고, (3) 서버·확장 버전 불일치 경고를 계산한다.

import { matchWorkspaceInstances, workspaceMatchTier } from './extensionBridge.js';

/**
 * 보내지 못한(`not-sent`) 실패의 원인 상태. 종전 controller_status 는 이런 실패에도 ICMP 프로브를 돌려
 * `host-unreachable` 로 적었다 — 실제로는 접속을 시도하지도 않았으므로 원인을 그대로 이름 붙인다(11-10 #1).
 * - `err.preSendCause.state` 가 있으면 그것(예: extension-disconnected)
 * - GPL_BRIDGE=only 에서 브리지 사유가 host-mismatch 면 `bridge-host-mismatch`
 * - 그 밖에는 null(= 실제 접속 실패이므로 도달성 프로브 대상)
 * @returns {null|{state:string, detail:string, nextStep:string|null}}
 */
export function preSendCauseOf(err) {
  if (!err) return null;
  const c = err.preSendCause;
  if (c && typeof c.state === 'string') {
    return { state: c.state, detail: String(c.detail ?? err.message ?? ''), nextStep: c.nextStep ?? null };
  }
  if (err.bridgeReason === 'host-mismatch' || (err.hostMismatch && err.sendOutcome === 'not-sent')) {
    return {
      state: 'bridge-host-mismatch',
      detail: String(err.message ?? '확장 창과 제어기 주소가 다르다'),
      nextStep: '확장 창의 IP 와 이 MCP 의 대상이 다르다 — extension_resolve {extensionInstanceId} 로 이 세션의 창을 고정하거나 VS Code 에서 연결을 확인할 것.',
    };
  }
  return null;
}

/**
 * 세션 대상(project_target) 폴더의 창 — 작업 폴더와 겹치는 창 중 제어기에 연결된 창, 여럿이면 가장 먼저 뜬 창.
 * 겹치는 창이 없으면 null(호출측이 종전 경로를 쓴다).
 */
export function pickSessionWindow(instances, sessionDir) {
  const matched = matchWorkspaceInstances(instances, sessionDir);
  if (matched.length === 0) return null;
  const connected = matched.filter((p) => p.connected === true);
  const pool = connected.length > 0 ? connected : matched;
  const instance = [...pool].sort((a, b) => (a.since ?? 0) - (b.since ?? 0)
    || String(a.extensionInstanceId).localeCompare(String(b.extensionInstanceId)))[0];
  return { instance, via: 'workspace-match' };
}

/**
 * 세션 대상과 다른 창(다른 제어기일 수 있다)을 읽었는가 — 그렇다면 `routeMismatch` 를 돌려준다(11-11).
 * 세션 대상이 없거나 폴더가 없으면 판단 근거가 없어 null. `readInstance` 가 없으면(구버전 레거시 큐) null.
 * @returns {null|{sessionTarget:{project:string|null, dir:string}, readFrom:{extensionInstanceId:string|null, workspace:string|null, ip:string|null, connected:boolean}, detail:string}}
 */
export function routeMismatchOf({ sessionTarget, readInstance }) {
  const dir = sessionTarget?.dir;
  if (!dir || !readInstance) return null;
  if (workspaceMatchTier(dir, readInstance.workspaceFolders) > 0) return null;
  return {
    sessionTarget: { project: sessionTarget.project ?? null, dir },
    readFrom: {
      extensionInstanceId: readInstance.extensionInstanceId ?? null,
      workspace: readInstance.workspace ?? null,
      ip: readInstance.ip ?? null,
      connected: !!readInstance.connected,
    },
    detail: `세션 대상(${sessionTarget.project ?? dir})의 창이 아니라 다른 창(${readInstance.workspace ?? readInstance.extensionInstanceId}, ${readInstance.ip ?? '?'})을 읽었다 — `
      + '출력이 없는 것은 대상 제어기의 무출력이 아닐 수 있다. extensionInstanceId 로 대상 창을 지정해 다시 읽을 것.',
  };
}

function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** semver 비교 — 둘 중 하나라도 해석할 수 없으면 null(모름). a>b 면 1, 같으면 0, 작으면 -1. */
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

/**
 * MCP 서버 버전과 연결된 확장 창의 버전이 다르면 경고(11-10 #2) — globalStorage 사본이 옛 확장에 덮여
 * 세션마다 서버 버전이 달랐다. 소스 직접 실행(`dev`)이거나 버전을 알 수 없으면 null.
 * @returns {null|{serverVersion:string, extensionVersion:string, relation:'server-older'|'server-newer', detail:string}}
 */
export function serverVersionWarning(serverVersion, extensionVersion) {
  const cmp = compareSemver(serverVersion, extensionVersion);
  if (cmp === null || cmp === 0) return null;
  return {
    serverVersion: String(serverVersion),
    extensionVersion: String(extensionVersion),
    relation: cmp < 0 ? 'server-older' : 'server-newer',
    detail: `MCP 서버(v${serverVersion})와 연결된 확장(v${extensionVersion})의 버전이 다르다 — `
      + (cmp < 0
        ? '서버가 더 옛 버전이라 최신 기능(주소 자동 추종 등)이 빠졌을 수 있다. 확장 활성화 때 globalStorage 사본이 갱신되므로 Claude Code 에서 /mcp 로 재연결할 것.'
        : '확장이 더 옛 버전이다. VS Code 확장을 업데이트할 것.'),
  };
}

// ── 1402 점유 창 · 창 연결 (2026-12-10, inbox 11-13 deploy-routes / 12-03 ai-connect / 12-09 clear-needs-connect) ──────────
// 1402 는 단일 클라이언트다. 같은 제어기(ip:port)에 연결된 창이 따로 있으면, 미연결 창이 새로 접속을 열어도 항상 거부된다
// (ECONNREFUSED) — 종전에는 이것이 `CONTROLLER_UNVERIFIED` 로만 보여 "제어기가 이상한가"로 읽혔다. 보내기 전에 점유 창을 찾아 이름으로 알린다.

const sameIp = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/**
 * 같은 제어기(ip, 포트가 둘 다 알려졌으면 포트까지)에 연결돼 있는 **다른** 창 — 1402 를 쥔 창이다.
 * `connected:true` 만 점유로 본다(필드가 없는 옛 presence 는 모름 = 점유 아님). 여럿이면 가장 먼저 뜬 창.
 * @returns {object|null} presence 레코드
 */
export function findConsoleHolder(instances, { excludeId, ip, port } = {}) {
  if (!Array.isArray(instances) || !ip) return null;
  const held = instances.filter((p) => p?.connected === true
    && p.extensionInstanceId !== excludeId
    && sameIp(p.ip, ip)
    && !(Number.isInteger(port) && Number.isInteger(p.port) && p.port !== port));
  if (held.length === 0) return null;
  return [...held].sort((a, b) => (a.since ?? 0) - (b.since ?? 0)
    || String(a.extensionInstanceId).localeCompare(String(b.extensionInstanceId)))[0];
}

const describeWindow = (p) => ({
  extensionInstanceId: p?.extensionInstanceId ?? null,
  workspace: p?.workspace ?? null,
  ip: p?.ip ?? null,
  port: p?.port ?? null,
  connected: !!p?.connected,
});

/**
 * `CONSOLE_HELD_BY_OTHER_WINDOW` 응답 — 대상 창이 1402 를 못 얻는 원인이 "다른 창이 쥐고 있음"임을 드러낸다.
 * `action`: 'deploy' 면 점유 창에 배포를 넘기는 선택지(`deploy_project.extensionInstanceId`)를 함께 낸다.
 * 보내지 않았다(not-sent). 점유 창의 연결을 끊거나 점유 창을 쓰는 것은 그 창에서 하던 일(디버그 등)에 영향을 주므로 사용자 동의가 필요하다.
 */
export function consoleHeldResult({ window, holder, ip, port, action }) {
  const heldBy = describeWindow(holder);
  const target = describeWindow(window);
  const where = `${ip ?? holder?.ip}:${port ?? holder?.port ?? 1402}`;
  const holderLabel = `${heldBy.workspace ?? '(이름 없음)'} 창(${heldBy.extensionInstanceId})`;
  const options = [
    `이 창(${target.workspace ?? target.extensionInstanceId})을 쓰려면: 점유 창의 연결을 끊고(extension_command gpl.ai.debug.disconnect, extensionInstanceId:"${heldBy.extensionInstanceId}") connect_controller {extensionInstanceId:"${target.extensionInstanceId}"} — 점유 창에서 하던 일(디버그 등)이 끊기므로 사용자 동의를 받은 뒤에만.`,
  ];
  if (action === 'deploy') {
    options.unshift(`점유 창에 배포를 넘기려면: deploy_project 에 extensionInstanceId:"${heldBy.extensionInstanceId}" 를 명시해 다시 호출 — 그 창의 워크스페이스 설정(gpl.deploy.preprocess 등)이 적용되고 저장 안 된 편집기 변경(saveDirty)은 그 창 기준이다(실기 검증 전).`);
  }
  options.push('연결 상태를 바꾸지 않고 읽기만 하려면 show_threads·controller_status 처럼 점유 창으로 나가는 도구를 쓴다.');
  return {
    ok: false,
    error: 'CONSOLE_HELD_BY_OTHER_WINDOW',
    sent: false,
    outcome: 'not-sent',
    detail: `명령 콘솔(${where})을 다른 VS Code 창 ${holderLabel}이 연결해 쥐고 있다 — 명령 콘솔은 단일 클라이언트라 `
      + `대상 창(${target.workspace ?? target.extensionInstanceId})이 접속하면 거부된다(ECONNREFUSED). 제어기 이상이 아니다. 제어기에는 보내지 않았다.`,
    window: target,
    heldBy,
    recovery: {
      action: 'RESOLVE_CONSOLE_HOLDER',
      retryCurrentCommand: false,
      safeToRepeat: false,
      detail: options.join(' / '),
      options,
    },
  };
}

/** 확장 판 하한이 있는 deploy_project 옵션 — 이보다 옛 확장은 인자를 조용히 버린다(CHANGELOG 0.27.14: preprocess 인자 추가). */
export const DEPLOY_OPTION_MIN_VERSIONS = Object.freeze({
  preprocess: { minVersion: '0.27.14', label: 'preprocess(배포 전처리)' },
});

/**
 * 도구 옵션이 연결된 확장 판에 없어 **조용히 무시됐을 가능성**이 있으면 경고 문구를 돌려준다(11-17·11-18).
 * 근거는 확장 버전이다 — 옛 확장은 모르는 인자를 버리므로 결과에 흔적이 없다. `sent` 는 이번 호출이 보낸 값(undefined 는 안 보낸 것).
 * 버전을 모르거나 해석할 수 없으면 판단 근거가 없어 [] (경고하지 않는다).
 * @returns {string[]}
 */
export function unsupportedOptionWarnings(sent, extensionVersion, table = DEPLOY_OPTION_MIN_VERSIONS) {
  const warnings = [];
  if (!sent || typeof sent !== 'object') return warnings;
  for (const [key, { minVersion, label }] of Object.entries(table)) {
    if (sent[key] === undefined || sent[key] === false) continue;
    const cmp = compareSemver(extensionVersion, minVersion);
    if (cmp === null || cmp >= 0) continue;
    warnings.push(`이 확장 판(v${extensionVersion})은 ${label} 옵션을 모른다(v${minVersion} 부터) — 보낸 ${key} 는 무시됐고 결과에 반영되지 않았다. 확장을 업데이트하거나(extension_status 의 버전 확인) 이 옵션 없이 쓸 것.`);
  }
  return warnings;
}

/**
 * 배포를 수행한 창이 끝난 뒤에도 제어기에 연결되지 않은 채인가 — 후속 조회·Start 가 `extension-disconnected` 로 막히는 이유(12-03).
 * `before`·`after` 는 그 창의 presence(배포 전·후). 연결 여부를 모르면(필드 없음) consoleKept:null.
 * @returns {{consoleKept:boolean|null, window:object, nextStep:string|null}}
 */
export function deployWindowState(before, after) {
  const w = after ?? before;
  const connectedNow = typeof w?.connected === 'boolean' ? w.connected : null;
  const kept = connectedNow;
  return {
    consoleKept: kept,
    window: describeWindow(w),
    nextStep: kept === false
      ? '배포는 끝났지만 이 창은 제어기에 연결되지 않은 채다(배포가 일시 접속했다 놓았다). 이어서 조회·Start 를 하려면 connect_controller 로 창을 연결할 것 — 창의 마지막 대상이 GPL_HOST 와 다르면 host 를 명시한다.'
      : null,
  };
}
