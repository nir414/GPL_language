#!/usr/bin/env node
// GPL Controller MCP server.
// Brooks / Precise Automation PA 제어기를 1402 ASCII 콘솔로 조작한다.
// Claude(Desktop/Cowork/Code)가 compile / run / debug 도구를 호출할 수 있게 노출.
//
// 설정(환경변수):
//   GPL_HOST       제어기 IP            (기본 192.168.0.1) — 브리지 모드(auto/only)에서는 확장 창이 살아 있으면
//                  **그 창의 현재 연결 주소를 따른다**(resolveControllerAddress, §1-GU). 이 값은 창이 없을 때의
//                  직접 접속 주소이자, 창이 여럿일 때의 동률 깨기 힌트다. 설정 파일에 적지 않아도 된다.
//   GPL_PORT       콘솔 포트            (기본 1402, 위와 같은 규칙)
//   GPL_TIMEOUT_MS 명령 타임아웃(ms)    (기본 15000)
//   GPL_LOCK_WAIT_MS 배포 잠금 대기 상한(ms) (기본 20000) — VS Code 확장이 FTP 업로드/배포 중이면
//                  Compile/Start/Load/Unload를 이 시간까지 기다렸다 진행, 초과 시 거부 (src/deployLock.js)
//   GPL_BRIDGE     확장 브리지 사용     (auto 기본 | only | off) — auto: VS Code GPL 확장이 살아 있으면 1402 명령을
//                  확장 세션으로 보내고(세션 경쟁 없음·확장의 명령 정책 적용), 없으면 직접 접속. only: 브리지 필수.
//                  off: 항상 직접 접속(종전 동작). (src/extensionBridge.js)
//   GPL_VSCODE_CLI 확장을 깨울 때 쓸 VS Code CLI (기본 code)
//
// 주의: stdout은 MCP 전송 채널이다. 로그는 반드시 stderr(console.error)로만.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ControllerConsole } from './console.js';
import {
  parseStatus,
  extractData,
  parseCompileErrors,
  parseThreadList,
  parseThreadDetail,
  compactThread,
  summarizeThreads,
  parseShowVariable,
  parseBreakList,
  hasBreakpointAt,
  parseDataIdResponse,
  parseResourceProbes,
  acceptedRate,
  PAUSED_STATES,
  statusHint,
  isSuccess,
} from './parse.js';
import { IDENTITY_DATAIDS, POWER_STATE_DATAID, parseIdentity, createIdentityProbe, powerEnabledFromDataId, evaluateIdentity } from './identity.js';
import { buildStackReport } from './stackUsage.js';
import { localNamesAt, frameLocation, onlyNonCodeBetween, localSourceCandidates, callSiteLineOf, parseStackFrames } from './procedureLocals.js';
import { readDeployLock, waitForDeployLockRelease, describeDeployLock, DEPLOY_GUARDED_COMMAND_RE } from './deployLock.js';
import { isStopAllCommand, requestDeployCancellation } from './deployCancellation.js';
import {
  resolveBridge,
  readExtensionPresence,
  callExtensionCommand,
  listExtensionInstances,
  resolveExtensionInstance,
  takeLateResponse,
  bridgeUnavailableHint,
  describeHostMismatch,
  hostMismatchFix,
  isRetrySafeCommand,
  BRIDGE_COMMAND_ID_PATTERN,
  bridgeHealthSummary,
  describeBridgeFailure,
  resolveControllerAddress,
  assessWindowAddress,
  describeAddressSource,
  pickConsoleRouteInstance,
  DEFAULT_CONTROLLER_HOST,
  DEFAULT_CONTROLLER_PORT,
} from './extensionBridge.js';
import {
  preSendCauseOf, pickSessionWindow, routeMismatchOf, serverVersionWarning,
  findConsoleHolder, consoleHeldResult, unsupportedOptionWarnings, deployWindowState,
} from './routing.js';
import { partitionStopTargets } from './stopTargets.js';
import { sameSourceFile, splitLibraryQualifiedFile, nestedLibraryOf } from './libraryLocation.js';
import { compilerCommandOptions, controllerResponseOutcome } from './commandOptions.js';
import {
  listOperations,
  activeOperations,
  readOperation,
  describeOperation,
  operationRecovery,
  isTerminalOperationState,
  DeliveredResultMemory,
  compactOperation,
  compactOperationRecord,
  compactOperationResult,
  summarizeOperationResult,
} from './operations.js';
import { runBatch, normalizeCommandInput, BATCH_MAX } from './batch.js';
import { aiBlockedResult, AI_BLOCKED_COMMANDS } from './aiPolicy.js';
import { SERVER_INSTRUCTIONS, DOC_COMMENT_GUIDE } from './guidelines.js';
import { captureFilesFor, searchCapture } from './consoleCapture.js';
import { readControllerClock, syncControllerClock, clockStatusField, summarizeClockSync } from './clock.js';
import { deployTargetArgs, projectForCommand, resolveUnloadTarget, sessionTargetAfterDeploy, targetSourceOf } from './configuredTarget.js';
import { debugSessionRefusal } from './debugSessionGuard.js';
import { isUploadConnectionLostFailure, isUploadTimeoutFailure, uploadConnectionLostRecovery, uploadTimeoutRecovery } from './deployRecovery.js';
import {
  UNLOAD_RISK_REFUSAL,
  PROJECT_NOT_RUNNABLE,
  readUnloadRiskState,
  assessUnloadRisk,
  parseUnloadCommand,
  unloadRiskRefusalResult,
  unloadTimeoutGuidance,
  compiledProjectFromResponse,
  markGroupCompile,
  readGprInfo,
  notRunnableStartDetail,
  isNotRunnableStartFailure,
} from './unloadRisk.js';
import {
  SEND_OUTCOME_NOT_SENT,
  SEND_OUTCOME_UNKNOWN,
  taggedError,
  sendOutcomeOf,
  commandFailureResult,
  classifyReachability,
  summarizeLocalConnections,
  UnknownCommandMemory,
  unknownCommandResult,
  UNKNOWN_COMMAND_STATUS,
  classifyCompileAbortError,
  livenessFromProbe,
} from './outcome.js';
import { extensionCommandLogLines } from './operations.js';

// 제어기 주소는 고정값이 아니다 — 확장 창이 살아 있으면 그 창의 연결 주소를 따른다(controllerAddress, §1-GU).
const CONFIGURED_HOST = String(process.env.GPL_HOST || '').trim() || null;
const CONFIGURED_PORT = /^\d+$/.test(String(process.env.GPL_PORT || '').trim()) ? parseInt(process.env.GPL_PORT, 10) : null;
const TIMEOUT = parseInt(process.env.GPL_TIMEOUT_MS || '15000', 10);
/** Unload 응답 대기 하한(ms) — 확장 `controller/commands/projectCommands.UNLOAD_TIMEOUT_MIN_MS` 와 같은 값(2026-10-27 inbox 실측 근거). */
const UNLOAD_TIMEOUT_MIN_MS = 180_000;
const IDLE_CLOSE = parseInt(process.env.GPL_IDLE_CLOSE_MS || '30000', 10);
const LOCK_WAIT_MS = parseInt(process.env.GPL_LOCK_WAIT_MS || '20000', 10);

// ── 빌드 스탬프 ───────────────────────────────────────────────────────────
// scripts/bundle-mcp.js가 esbuild define으로 JSON 문자열을 주입한다(확장 버전·빌드 시각·git sha). 소스를 직접 실행하면
// 식별자가 없으므로 'dev'. 목적(GitHub #23): globalStorage 사본이 구버전으로 남아도 "지금 어느 번들이 돌고 있나"를
// stderr ready 줄·get_session_log·controller_status.server로 즉시 알 수 있게 한다(McpServer version 문자열도 이 값).
const BUILD = (() => {
  try {
    // eslint-disable-next-line no-undef
    if (typeof __GPL_MCP_BUILD_JSON__ === 'string') return JSON.parse(__GPL_MCP_BUILD_JSON__);
  } catch { /* noop */ }
  return { version: 'dev', builtAt: null, gitSha: null, bundled: false };
})();
const BUILD_LABEL = `v${BUILD.version}${BUILD.gitSha ? ` ${BUILD.gitSha}` : ''}${BUILD.builtAt ? ` (${BUILD.builtAt})` : ' (unbundled source)'}`;

// ── 세션 로그 ─────────────────────────────────────────────────────────────
// 모든 도구 호출과 1402 명령을 타임스탬프/소요시간/STATUS와 함께 기록한다.
// 목적: ① 사용자가 파일을 tail 하면 AI가 지금 뭘 하는지 실시간으로 보인다
//       ② 왕복 낭비 분석용 원본을 그대로 복사해 공유할 수 있다
//       ③ get_session_log로 AI 스스로 호출 횟수를 점검할 수 있다.
const LOG_DIR = process.env.GPL_MCP_LOG_DIR || path.join(os.tmpdir(), 'gpl-mcp');
let LOG_FILE = null;
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  LOG_FILE = path.join(LOG_DIR, `gpl-mcp-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.log`);
} catch { /* 파일 로그 실패 시 링버퍼만 사용 */ }

const logRing = [];
let cmdSeq = 0; // 1402 명령 누적 수(도구별 왕복 수 계산용)
let extCmdSeq = 0; // 확장이 대신 보낸 명령 수(배포의 Compile 등 — 2026-10-22 보고: deploy 항목이 "1402 0회" 로 찍혔다)

// 이 세션에서 응답 없이 끝난 채널 교란 가능 명령(Unload/Compile/Load/Start) — controller_status 가 거부를 가를 때
// "재부팅 후보" 확신도와 "복구 창이 지나도 거부" 안내의 근거로 쓴다(2026-10-23 보고). 관측이지 인과가 아니다.
let lastDisruptiveFailure = null; // { command, kind, at } | null
const DISRUPTIVE_COMMAND_RE = /^\s*(unload|compile|load|start)\b/i;
function noteDisruptiveFailure(command, error) {
  if (!DISRUPTIVE_COMMAND_RE.test(String(command ?? ''))) return;
  const text = `${error?.code ?? ''} ${error?.message ?? error ?? ''}`;
  const kind = /\b(ECONNRESET|EPIPE|ECONNABORTED)\b/.test(text) ? 'reset'
    : /timed out|time.?out|타임아웃|ETIMEDOUT/i.test(text) ? 'timeout'
      : /closed without response|ECONNCLOSED/i.test(text) ? 'closed' : null;
  if (kind) lastDisruptiveFailure = { command: String(command).trim(), kind, at: Date.now() };
}

function logLine(text) {
  const line = `${new Date().toISOString()} ${text}`;
  logRing.push(line);
  if (logRing.length > 2000) logRing.shift();
  if (LOG_FILE) {
    try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch { /* noop */ }
  }
}

const clip = (s, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

const consoleClient = new ControllerConsole({
  host: CONFIGURED_HOST ?? DEFAULT_CONTROLLER_HOST,
  port: CONFIGURED_PORT ?? DEFAULT_CONTROLLER_PORT,
  commandTimeoutMs: TIMEOUT,
  idleCloseMs: IDLE_CLOSE,
  onCommand: ({ command, ms, raw, error }) => {
    cmdSeq++;
    const tag = error ? `ERROR ${error.message}` : `STATUS ${parseStatus(raw).code}`;
    logLine(`  1402> ${command} | ${ms}ms | ${tag}`);
    if (error) noteDisruptiveFailure(command, error);
  },
});

// instructions는 initialize 응답으로 나가 도구 호출 **전에** 읽힌다 — 제어기 안전 규칙과
// GPL 문서화 주석 규약(코드를 쓰거나 고칠 때)을 여기서 알린다. 본문은 src/guidelines.js.
const server = new McpServer(
  { name: 'gpl-controller-mcp', version: String(BUILD.version) },
  { instructions: SERVER_INSTRUCTIONS },
);

function textResult(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: 'text', text }] };
}

// instructions를 쓰지 않는 클라이언트에서도 규약을 가져갈 수 있게 리소스로도 노출한다.
// (도구 목록은 매 요청에 실리므로 참고 문서는 도구가 아니라 리소스로 둔다.)
server.resource(
  'gpl-doc-comment-guide',
  'gpl://guidelines/doc-comment',
  {
    title: 'GPL 문서화 주석 규약',
    description: 'GPL 소스를 쓰거나 고칠 때 선언 위에 남기는 문서화 주석 형식(설명 · # Parameters · # Returns · # Examples)과 골격 생성 방법.',
    mimeType: 'text/markdown',
  },
  async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: DOC_COMMENT_GUIDE }] }),
);

// ── 배포 잠금 가드 ────────────────────────────────────────────────────────
// VS Code 확장이 FTP 업로드/배포 중이면 %TEMP%/gpl-controller/<ip>.lock.json을 잡고 있다(확장 deployLock.ts와
// 파일 계약 공유). 업로드 도중 Compile/Start(그리고 /GPL 폴더를 건드리는 Load/Unload)가 겹치면 제어기가 죽을
// 수 있어(2026-08-20 관찰, GitHub #17) 해당 명령은 잠금이 풀릴 때까지 유한 대기 후 진행하고, 초과 시 거부한다.
// 대기를 서버가 내장하므로 AI가 폴링 왕복을 반복할 필요가 없다(§1-AS와 같은 취지).
async function guardDeployLock(command) {
  if (!DEPLOY_GUARDED_COMMAND_RE.test(command)) return;
  const first = readDeployLock(currentHost());
  if (!first) return;
  logLine(`  lock  배포 잠금 대기: ${describeDeployLock(first)} (최대 ${LOCK_WAIT_MS}ms) ← ${command}`);
  const wait = await waitForDeployLockRelease(currentHost(), { maxMs: LOCK_WAIT_MS });
  if (wait.released) {
    logLine(`  lock  해제 확인 (${wait.waitedMs}ms 대기) → ${command}`);
    return;
  }
  throw taggedError(
    `배포 잠금 보유 중 — ${describeDeployLock(wait.holder)}. VS Code 확장의 업로드/배포가 끝나기 전에는 ` +
    'Compile/Start/Load/Unload를 보내지 않는다(업로드 도중 겹치면 제어기 이상 유발). 우회하지 말고 잠시 후 ' +
    `재시도하거나 사용자에게 알린다. 잠금 파일: ${wait.file}`,
    SEND_OUTCOME_NOT_SENT,
  );
}

// ── Agent Bridge 라우팅 (2026-08-28) ──────────────────────────────────────
// VS Code 확장이 살아 있으면 1402 명령을 **확장 세션으로** 보낸다(extensionBridge.js). 확장이 keep-alive 세션을 쥔 채
// MCP가 따로 접속하면 두 세션이 경쟁해 "제어기는 정상인데 1402를 VS Code가 점유 중"이라는 막다른 결론이 나왔다.
// 확장 경로로 보내면 같은 직렬 큐·keep-alive 세션·명령 정책(Step 연타/정지 정착/Compile→Start 완충)을 그대로 쓴다.
// GPL_BRIDGE: auto(기본, 없으면 직접 접속) | only(브리지 필수 — 세션 단일화 보장) | off(항상 직접 접속).
const BRIDGE_MODE = (process.env.GPL_BRIDGE || 'auto').trim().toLowerCase();
const BRIDGE_RECHECK_MS = 3000;
let bridgeState = { available: false, reason: 'unchecked', presence: null, checkedAt: 0 };

async function currentBridge({ force = false, wake = false } = {}) {
  const now = Date.now();
  if (!force && now - bridgeState.checkedAt < BRIDGE_RECHECK_MS) return bridgeState;
  // projectDir 는 host-mismatch 판정에서 "같은 작업의 창" 을 가려내는 근거(§1-ES)다.
  const r = await resolveBridge(currentHost(), { mode: BRIDGE_MODE, wake, projectDir: sessionTarget?.dir ?? undefined, instanceId: pinnedInstanceId ?? undefined });
  bridgeState = { ...r, checkedAt: now };
  return bridgeState;
}

// ── 제어기 주소 (2026-11-04, §1-GU) ───────────────────────────────────────
// 브리지 모드에서 MCP 는 제어기에 직접 붙지 않으므로 주소의 정본은 확장 창의 현재 연결이다. 사용자가 확장에서
// 제어기 IP 를 바꾸면 presence 가 바뀌고, 다음 호출부터 이 값이 따라간다 — 설정 파일 재작성·/mcp 재연결이 필요 없다.
const ADDRESS_RECHECK_MS = 1000;
let addressState = { at: 0, value: null };
// 창이 여럿이고 연결 IP 가 서로 다를 때 이 세션이 따를 창을 런타임에 고정한다(extension_resolve {extensionInstanceId}, 11-10 #1).
// 여러 Claude 세션이 같은 .mcp.json 을 공유하므로 설정 파일 대신 프로세스(=세션) 안에만 둔다. 창이 사라지면 고정은 저절로 무효가 된다.
let pinnedInstanceId = null;

function controllerAddress({ force = false } = {}) {
  const now = Date.now();
  if (!force && addressState.value && now - addressState.at < ADDRESS_RECHECK_MS) return addressState.value;
  const value = resolveControllerAddress({
    configuredHost: CONFIGURED_HOST,
    configuredPort: CONFIGURED_PORT,
    mode: BRIDGE_MODE,
    instanceId: pinnedInstanceId ?? undefined,
    // 창이 여럿이면 이 작업의 창을 고른다 — 세션 대상이 아직 없으면 Claude Code 가 띄운 작업 폴더(cwd).
    projectDir: sessionTarget?.dir ?? process.cwd(),
  });
  const prev = addressState.value;
  if (prev && (prev.host !== value.host || prev.port !== value.port)) {
    logLine(`  addr  제어기 주소 ${prev.host}:${prev.port} → ${value.host}:${value.port} (${value.source}${value.via ? `/${value.via}` : ''})`);
    bridgeState.checkedAt = 0;   // 다른 제어기의 창 — 브리지 경로도 다시 고른다
  }
  consoleClient.retarget(value.host, value.port);
  addressState = { at: now, value };
  return value;
}

function currentHost() { return controllerAddress().host; }
function currentPort() { return controllerAddress().port; }

/** 브리지를 못 쓸 때의 안내 — 주소 불일치면 IP 를 박은 조치 문구, 아니면 사유별 일반 문구. */
function bridgeHint(b) {
  return b?.hostMismatch ? hostMismatchFix(b.hostMismatch) : bridgeUnavailableHint(b?.reason);
}

/**
 * 확장 명령 1건 호출(브리지). 결과는 확장 명령의 반환값 그대로.
 * `instanceId` 를 주면 그 창의 큐로만 보낸다 — 생략하면 현재 경로(제어기에 연결된 창 → 리더 순, 또는 레거시 큐).
 */
async function callExtension(command, args, { timeoutMs, instanceId } = {}) {
  const b = await currentBridge();
  if (!b.available) {
    const err = new Error(
      `확장 브리지를 쓸 수 없다 (${b.reason}). ${bridgeHint(b)}`,
    );
    err.bridgeReason = b.reason;
    err.hostMismatch = b.hostMismatch ?? null;
    err.sendOutcome = SEND_OUTCOME_NOT_SENT;
    throw err;
  }
  const target = instanceId ?? b.presence?.extensionInstanceId ?? undefined;
  return callExtensionCommand(currentHost(), command, args, { timeoutMs: timeoutMs ?? 30_000, instanceId: target });
}

/**
 * 잠금 가드를 거친 전송. 확장 브리지가 있으면 그쪽으로, 없으면 직접 접속.
 * 폴백 규칙: 브리지가 **명령을 실행하지 않았음이 확실한** 실패(요청 거부·확장 미존재)면 직접 전송으로 넘어가고,
 * 모호한 실패(타임아웃·확장 내부 오류)는 조회 명령만 재전송한다 — 상태 변경 명령 중복 전송 금지.
 */
async function sendGuarded(command, opts) {
  // 주소를 정한 확장 창이 미연결이고 그 IP 가 GPL_HOST 와 다르면 보내지 않는다(extensionBridge.assessWindowAddress 의 규칙).
  const disconnected = assessWindowAddress(controllerAddress());
  if (disconnected) {
    logLine(`  1402> ${command} | 전송 안 함 | extension-disconnected (창 ${disconnected.windowIp}, GPL_HOST ${disconnected.configuredHost})`);
    throw taggedError(`${disconnected.detail} ${disconnected.nextStep}.`, SEND_OUTCOME_NOT_SENT,
      { code: 'extension-disconnected', preSendCause: { state: disconnected.reason, detail: disconnected.detail, nextStep: disconnected.nextStep }, extensionDisconnected: disconnected });
  }
  // 그룹 Compile 뒤 Unload 는 확인(confirm) 없이는 보내지 않는다 — 확장과 같은 파일·같은 판정(src/unloadRisk.js).
  // 잠금 대기보다 먼저 본다(어차피 보내지 않을 명령을 기다릴 이유가 없다).
  const unloadRisk = parseUnloadCommand(command) ? assessUnloadRisk(readUnloadRiskState(currentHost()), command) : null;
  if (unloadRisk?.risky && opts?.confirmUnloadRisk !== true) {
    logLine(`  1402> ${command} | 전송 안 함 | ${UNLOAD_RISK_REFUSAL} (그룹 Compile: ${unloadRisk.groupProjects.join(', ')})`);
    throw taggedError(unloadRiskRefusalResult(unloadRisk).detail, SEND_OUTCOME_NOT_SENT,
      { code: UNLOAD_RISK_REFUSAL, refused: UNLOAD_RISK_REFUSAL, unloadRisk });
  }
  await guardDeployLock(command);
  const b = await currentBridge();
  if (b.available) {
    const cmdTimeout = opts?.timeoutMs ?? TIMEOUT;
    const res = await callExtensionCommand(currentHost(), 'gpl.controller.sendCommand', {
      command,
      timeoutMs: cmdTimeout,
      waitForStatusClose: opts?.waitForStatusClose === true,
      // 확장은 `Set Break`/`Nobreak`를 에디터 중단점에도 반영한다(빨간 점). 스스로 정리하는
      // 임시 BP만 여기서 제외한다 — 안 그러면 빨간 점이 깜빡인다.
      ...(opts?.mirrorBreakpoints === false ? { mirrorBreakpoints: false } : {}),
      // 사용자 동의를 받은 위험 Unload — 확장의 전송 가드도 같은 확인을 요구한다.
      ...(opts?.confirmUnloadRisk === true ? { confirmUnloadRisk: true } : {}),
      // 현재 경로 = 제어기에 연결된 창(없으면 리더) — resolveBridge 가 pickConsoleRouteInstance 로 고른 값.
      // 1402 는 단일 클라이언트라 미접속 창(리더라도)으로 보내면 그 창이 새로 접속하다 ECONNREFUSED 가 난다(§1-EK).
    }, { timeoutMs: cmdTimeout + 20_000, instanceId: b.presence?.extensionInstanceId ?? undefined });

    if (res.ok && res.result && typeof res.result.raw === 'string') {
      cmdSeq++;
      logLine(`  1402> ${command} | ${res.ms}ms | via extension | STATUS ${parseStatus(res.result.raw).code}`);
      return res.result.raw;
    }
    // 확장의 명령 정책이 안전 조건을 채우지 못해 **보내지 않은** 경우 — 직접 접속으로 우회하지 않는다(정책 무력화 방지).
    if (res.ok && res.result?.error === 'policy-hold') {
      logLine(`  1402> ${command} | via extension | policy-hold ${res.result.code}`);
      throw taggedError(
        `확장 명령 정책이 보류했다(${res.result.code}): ${res.result.detail} ` +
        '제어기에는 보내지 않았다. 조건이 풀린 뒤(스레드 정지/정착) 다시 시도할 것 — 직접 접속으로 우회하지 말 것.',
        SEND_OUTCOME_NOT_SENT,
        { policyCode: res.result.code },
      );
    }
    // 확장의 전송 가드가 보내지 않은 경우 — 위험 Unload(확인 필요)·실행 불가 프로젝트 Start. 직접 접속으로 우회하지 않는다.
    if (res.ok && [UNLOAD_RISK_REFUSAL, PROJECT_NOT_RUNNABLE].includes(res.result?.error)) {
      logLine(`  1402> ${command} | via extension | ${res.result.error} (보내지 않음)`);
      throw taggedError(res.result.detail, SEND_OUTCOME_NOT_SENT, {
        code: res.result.error,
        via: 'extension-bridge',
        ...(res.result.error === UNLOAD_RISK_REFUSAL ? {
          refused: UNLOAD_RISK_REFUSAL,
          unloadRisk: assessUnloadRisk(readUnloadRiskState(currentHost()), command)
            ?? { risky: true, command, scope: 'project', groupProjects: res.result.groupProjects ?? [] },
        } : { runnableCandidates: res.result.runnableCandidates ?? [] }),
      });
    }
    if (res.ok && ['LOW_MEMORY', 'MEMORY_UNVERIFIED'].includes(res.result?.error)) {
      throw taggedError(res.result.detail, SEND_OUTCOME_NOT_SENT, {
        code: res.result.error, precheck: res.result.precheck, via: 'extension-bridge',
      });
    }
    // 확장이 명령을 **실행했는데 전송이 실패**한 경우(`result.ok:false`, 예: ECONNREFUSED·타임아웃) — 확장 세션의 판정이다.
    // 직접 접속으로 다시 보내지 않는다: 그 창이 소켓을 쥐고 있으면 직접 연결은 어차피 거부되고(1402 단일 클라이언트),
    // 상태 변경 명령은 확장이 이미 보냈을 수 있어 중복 위험이다. 종전에는 이 분기가 없어 아래 직접 폴백으로 떨어졌다(§1-EO).
    if (res.ok && res.result && res.result.ok === false) {
      const detail = String(res.result.detail ?? res.result.error ?? 'unknown');
      const code = (detail.match(/\b(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ENOTFOUND)\b/) || [])[1];
      const notSent = /\b(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND)\b/.test(detail) || /Connection closed with no response/i.test(detail);
      logLine(`  1402> ${command} | via extension | FAILED ${detail}`);
      throw taggedError(
        `확장 세션에서 전송 실패(${res.result.error ?? 'command-failed'}): ${detail}. ` +
        '확장 창이 제어기 연결을 맡고 있으므로 직접 접속으로 다시 보내지 않는다 — ' +
        (notSent ? '제어기에는 보내지지 않았다.' : '보냈을 수 있어 결과 미확정이다(show_threads 로 관측).') +
        ' 확장 Output(GPL Language Support)의 [Command] … (agent) 줄과 extension_status 의 connected 를 볼 것.',
        notSent ? SEND_OUTCOME_NOT_SENT : SEND_OUTCOME_UNKNOWN,
        { bridgeError: res.result.error ?? 'command-failed', via: 'extension-bridge', ...(code ? { code } : {}) },
      );
    }
    const bridgeFailure = describeBridgeFailure(res);
    // 브리지가 요청을 **집어 가지도 않은** 타임아웃(sent:false)인데 그 창이 제어기에 연결돼 있는 경우 — 직접 접속하면
    // 그 창이 쥔 소켓 때문에 ECONNREFUSED 가 나고, AI 는 그것을 제어기 이상으로 읽는다(2026-10-14 실측 §1-EO:
    // 앞선 gpl.deploy 가 토스트 await 로 끝나지 않아 그 창의 순차 큐가 막혀 있었다). 보내지 않았음이 확실하므로 NOT_SENT.
    if (res?.error === 'bridge-timeout' && res.sent === false && b.presence?.connected === true) {
      logLine(`  bridge 미수거(${bridgeFailure.detail}) — 연결된 창이라 직접 접속으로 폴백하지 않음: ${command}`);
      bridgeState.checkedAt = 0;
      throw taggedError(
        `확장 창(${b.presence.extensionInstanceId})이 ${res.ms}ms 안에 요청을 집어 가지 않았다 — 제어기에는 보내지 않았다. ` +
        '그 창이 제어기 연결을 맡고 있어 직접 접속은 거부되므로 시도하지 않는다. 확장의 브리지는 요청을 한 번에 하나씩 처리하니 ' +
        '앞선 장시간 명령(배포 등)이 끝나지 않았을 가능성이 크다 — operation_status 와 확장 Output 의 [Bridge] 줄을 확인하고, ' +
        '창이 응답하지 않으면 사용자에게 알릴 것. 제어기 다운으로 결론내지 말 것.',
        SEND_OUTCOME_NOT_SENT,
        { bridgeError: bridgeFailure.error, via: 'extension-bridge', requestId: res.requestId ?? null },
      );
    }
    const ambiguous = bridgeFailure.error === 'bridge-timeout' || bridgeFailure.error === 'command-failed' || bridgeFailure.error === 'response-parse-failed';
    if (ambiguous && !isRetrySafeCommand(command)) {
      throw taggedError(
        `확장 브리지 전송 결과를 확인하지 못했다(${bridgeFailure.error}: ${bridgeFailure.detail}). '${command}'는 상태 변경 명령이라 ` +
        '중복 전송 위험이 있어 직접 재전송하지 않는다. show_threads 등으로 현재 상태를 확인한 뒤 판단할 것.',
        SEND_OUTCOME_UNKNOWN,
        { bridgeError: bridgeFailure.error },
      );
    }
    if (BRIDGE_MODE === 'only') {
      // 브리지가 명령을 보냈는지는 res.error 에 달렸다 — 모호한 실패면 결과 미확정.
      throw taggedError(
        `GPL_BRIDGE=only — 확장 브리지 실패(${bridgeFailure.error}: ${bridgeFailure.detail}). 직접 접속으로 폴백하지 않는다.`,
        ambiguous ? SEND_OUTCOME_UNKNOWN : SEND_OUTCOME_NOT_SENT,
        { bridgeError: bridgeFailure.error },
      );
    }
    logLine(`  bridge 실패(${bridgeFailure.error}: ${bridgeFailure.detail}) → 직접 접속으로 폴백: ${command}`);
    bridgeState.checkedAt = 0;   // 다음 호출에서 presence 재확인
  } else if (BRIDGE_MODE === 'only') {
    throw taggedError(
      `GPL_BRIDGE=only — 확장 브리지를 쓸 수 없다(${b.reason}). ${bridgeHint(b)}`,
      SEND_OUTCOME_NOT_SENT,
      { bridgeReason: b.reason, hostMismatch: b.hostMismatch ?? null },
    );
  }
  const raw = await consoleClient.send(command, opts);
  noteDirectGroupCompile(command, raw);
  return raw;
}

/**
 * 직접 접속(확장 없음)으로 그룹을 컴파일했으면 Unload 위험 표시를 켠다 — 브리지 경로는 확장의 전송 가드가 켠다.
 * 그룹 판정은 세션 대상 폴더의 `.gpr`(ProjectStart 유무)로만 한다. 모르면 켜지 않는다.
 */
function noteDirectGroupCompile(command, raw) {
  try {
    const project = compiledProjectFromResponse(command, raw);
    if (!project || !sessionTarget?.dir || !sameName(project, sessionTarget.project)) return;
    const info = readGprInfo(sessionTarget.dir);
    if (info && info.runnable === false && markGroupCompile(currentHost(), project, 'mcp-direct')) {
      logLine(`  unload-risk 그룹 프로젝트 ${project} Compile 확인(직접 접속) — 이 부팅의 Unload 는 confirm 이 필요하다`);
    }
  } catch { /* 관측 실패는 전송 결과에 영향 없음 */ }
}

/** 위험 상태 Unload 가 결과 미확정(타임아웃 등)으로 끝났으면 "이 조합은 재부팅이 필요했다" 를 바로 싣는다. */
function withUnloadRiskGuidance(command, result) {
  if (result?.outcome !== SEND_OUTCOME_UNKNOWN || !parseUnloadCommand(command)) return result;
  const risk = assessUnloadRisk(readUnloadRiskState(currentHost()), command);
  if (!risk?.risky) return result;
  const guidance = unloadTimeoutGuidance(risk);
  return { ...result, unloadRiskGuidance: guidance, recommendedAction: `reboot-likely — ${guidance}` };
}

/** 현재 전송 경로 요약 — 응답에 실어 AI가 "누가 1402를 쓰는지" 추측하지 않게 한다. */
function transportInfo() {
  const p = bridgeState.presence;
  const address = controllerAddress();
  const disconnectedWindow = assessWindowAddress(address);
  return {
    mode: BRIDGE_MODE,
    // 제어기 주소와 그 출처 — source:'extension' 이면 확장 창의 현재 연결을 따른 값이다(§1-GU).
    controller: { host: address.host, port: address.port, source: address.source, via: address.via, pinned: pinnedInstanceId !== null && address.instanceId === pinnedInstanceId },
    using: bridgeState.available ? 'extension-bridge' : 'direct-tcp',
    reason: bridgeState.available ? null : bridgeState.reason,
    extension: p ? {
      version: p.extensionVersion,
      pid: p.pid,
      connected: p.connected,
      debugSessionActive: p.debugSessionActive,
      workspace: p.workspace ?? null,
      extensionInstanceId: p.extensionInstanceId ?? null,
    } : null,
    // 확장 버전과 이 서버 버전이 다르면 경고 — globalStorage 사본이 옛 확장에 덮이는 사고(11-10 #2)를 AI 가 바로 알아본다.
    versionWarning: serverVersionWarning(BUILD.version, p?.extensionVersion),
    // 같은 제어기를 보는 VS Code 창이 몇 개인지 — 2개 이상이면 배포 대상 창을 특정해야 한다(§6).
    extensionInstances: (bridgeState.instances ?? []).length,
    // 이 제어기를 보는 창은 없는데 다른 IP 에 살아 있는 창(§1-ES) — null 이 아니면 "확장 미실행" 이 아니라 .mcp.json GPL_HOST 문제다.
    // 창이 미연결인데 마지막 IP 가 GPL_HOST 와 다른 경우(extension-disconnected)도 같은 모양으로 채운다 — null 이면 오해를 부른다(11-05 #1).
    hostMismatch: bridgeState.hostMismatch ?? (disconnectedWindow
      ? {
        mcp: disconnectedWindow.configuredHost,
        reason: disconnectedWindow.reason,
        extensions: [{
          extensionInstanceId: disconnectedWindow.extensionInstanceId, ip: disconnectedWindow.windowIp, port: disconnectedWindow.windowPort,
          workspace: disconnectedWindow.workspace, connected: false,
        }],
        nextStep: disconnectedWindow.nextStep,
      }
      : null),
    extensionDisconnected: disconnectedWindow,
    // 1402 명령이 지금 어느 창으로 나가는지와 그 근거(§1-EK) — ECONNREFUSED 를 "제어기 이상"으로 읽기 전에 이것을 볼 것.
    consoleRoute: p && !bridgeState.legacy ? {
      extensionInstanceId: p.extensionInstanceId ?? null,
      via: bridgeState.routeVia ?? null,
      connected: !!p.connected,
    } : null,
    hint: bridgeState.available
      ? consoleRouteHint()
      : bridgeHint(bridgeState),
  };
}

/** 브리지가 켜져 있을 때의 경로 설명 — 창이 여럿이면 어느 창으로 왜 나가는지까지. */
function consoleRouteHint() {
  const count = (bridgeState.instances ?? []).length;
  const base = '1402 명령이 확장 세션(직렬 큐·keep-alive·명령 정책)을 통해 나간다 — 세션 경쟁 없음.';
  if (count < 2) return base;
  switch (bridgeState.routeVia) {
    case 'connected':
      return `${base} 창이 ${count}개지만 제어기에 연결된 창으로 나가므로 1402 단일 클라이언트 충돌이 없다.`;
    case 'explicit-instance':
      return `${base} 창이 ${count}개이고 지정된 창으로 나간다.`;
    case 'workspace-match':
      return `${base} 창이 ${count}개인데 어느 창도 제어기에 연결돼 있지 않아 세션 대상 폴더의 창이 접속한다(리더가 아님) — `
        + 'ECONNREFUSED 가 나면 다른 창·GDE 가 방금 세션을 쥔 것일 수 있다.';
    default:
      return `${base} 창이 ${count}개인데 어느 창도 제어기에 연결돼 있지 않아 리더 창이 접속한다 — `
        + 'ECONNREFUSED 가 나면 다른 창이 방금 세션을 쥔 것일 수 있으니 extension_list 의 connected 를 확인할 것.';
  }
}

// 이 세션에서 STATUS -714(존재하지 않는 명령)를 받은 명령 기억 — 같은 명령의 재전송을 캐시로 끊고,
// 같은 계열의 다른 표기에는 "이미 없다고 확인된 형제 명령" 목록을 실어 추측 재시도를 줄인다(개선안 §4·§5).
const unknownCommands = new UnknownCommandMemory();

// 이 세션에서 이미 본문까지 전달한 **완료** 결과 기억(§1-EP) — 같은 완료 결과의 재조회는 본문 없는 짧은 응답으로 끝낸다.
// (deploy_project 가 동기로 결과를 돌려줬는데도 operation_status 목록→상세→Show Memory 로 세 번 더 확인하던 낭비.)
const deliveredResults = new DeliveredResultMemory();

/**
 * 작업 상세 응답 한 곳 — deploy_project 완료·operation_status 상세·wait_operation 이 모두 이 모양을 쓴다.
 * 처음 전달: 축약 본문(verbose 면 원문) + recovery + next. 재전달: `redundant:true` 와 요약 한 줄만.
 */
function operationDetailResult(rec, { verbose = false, extra = {} } = {}) {
  const seen = deliveredResults.check(rec.operationId, rec.state);
  const terminal = isTerminalOperationState(rec.state);
  if (seen.redundant && !verbose) {
    return {
      ok: true,
      redundant: true,
      operationId: rec.operationId,
      state: rec.state,
      summary: describeOperation(rec),
      resultSummary: summarizeOperationResult(rec),
      deliveries: seen.deliveries,
      next: 'none',
      hint: '이미 전달한 완료 결과다 — 본문은 처음 응답에 있었다. 다시 조회하거나 다른 명령(Show Memory 등)으로 재확인하지 말고 다음 단계로 진행할 것. 원문이 꼭 필요하면 verbose:true.',
      ...extra,
    };
  }
  deliveredResults.mark(rec.operationId, rec.state);
  return {
    ok: rec.state !== 'FAILED',
    operation: verbose ? rec : compactOperationRecord(rec),
    summary: describeOperation(rec),
    resultSummary: summarizeOperationResult(rec),
    recovery: operationRecovery(rec),
    // next: 완료면 'none'(재확인 불필요) · 진행 중이면 'wait_operation'(폴링 대신 한 번 기다릴 것).
    next: terminal ? 'none' : rec.state === 'UNKNOWN' ? 'observe' : 'wait_operation',
    ...extra,
  };
}

async function runCommand(command, opts) {
  const known = unknownCommands.check(command);
  if (known.blocked) {
    logLine(`  1402> ${command} | 전송 생략 | 이미 STATUS ${UNKNOWN_COMMAND_STATUS} (${known.previous.count}회)`);
    return unknownCommandResult(command, known);
  }
  let raw;
  try {
    raw = await sendGuarded(command, opts);
  } catch (err) {
    noteDisruptiveFailure(command, err);
    return withUnloadRiskGuidance(command, commandFailureResult(command, err));
  }
  const status = parseStatus(raw);
  const ok = isSuccess(status);
  const result = { command, status, ok, data: extractData(raw) };
  if (controllerResponseOutcome(status) === SEND_OUTCOME_UNKNOWN) {
    result.outcome = SEND_OUTCOME_UNKNOWN;
    result.hint = '응답이 </STATUS> 종결자 없이 끝나 성공/실패를 확인할 수 없다. 같은 상태 변경 명령을 자동 재전송하지 말고, show_threads는 현재 상태 관측에만 사용한다(원래 명령 성공의 증명은 아님).';
    return result;
  }
  if (!ok) {
    // 실패 시 "무엇을 바꿔 재시도할지"를 응답에 함께 실어, 같은 부류의
    // 재시도 낭비(-780 eval 반복, -714 없는 명령 추측 등)를 그 자리에서 끊는다.
    // 여기는 제어기가 STATUS 로 거부한 **확정된 실패**다(outcome='completed').
    result.outcome = 'completed';
    if (status.code === UNKNOWN_COMMAND_STATUS) { unknownCommands.note(command); }
    const hint = statusHint(status.code);
    if (hint) result.hint = hint;
    if (known.relatedUnknown && known.relatedUnknown.length > 0) {
      result.relatedUnknownCommands = known.relatedUnknown;
      result.relatedUnknownNote = '같은 계열에서 이미 존재하지 않는 것으로 확인된 표기들이다 — 표기를 바꿔 계속 추측하지 말고 레퍼런스를 확인할 것.';
    }
  }
  return result;
}

/** 사용자 진입점의 전체 정지만 현재 호스트 배포에 취소로 전파한다. 내부 안전 Stop은 runCommand를 그대로 쓴다. */
function requestActiveDeployCancellation(reason) {
  const holder = readDeployLock(currentHost());
  const operationIds = new Set(activeOperations({ controllerId: currentHost() }).map((operation) => operation.operationId));
  if (holder?.operationId) operationIds.add(holder.operationId);
  const requests = [...operationIds].map((operationId) => requestDeployCancellation({
    operationId, controllerId: currentHost(), reason,
  }));
  if (requests.length) logLine(`  cancel ${requests.map((request) => request.operationId).join(', ')} ← ${reason}`);
  return requests;
}

async function runUserCommand(command, opts) {
  const cancellations = isStopAllCommand(command)
    ? requestActiveDeployCancellation('MCP controller_command Stop -all 요청')
    : [];
  const result = await runCommand(command, opts);
  return cancellations.length
    ? { ...result, cancelledOperationIds: cancellations.map((request) => request.operationId) }
    : result;
}

/**
 * 현재 제어기 중단점 목록.
 *
 * `Show Break`는 `<STATUS>`가 목록 **앞**에 오는 응답이라 `runCommand`의 `data`
 * (= STATUS 이후를 잘라 내는 `extractData`)에는 아무것도 남지 않는다 — 그래서 원시 응답을
 * 직접 파싱한다. 조회에 실패하면 `list: null`(모른다)이며, "중단점이 없다"로 바꿔 말하지 않는다.
 */
async function showBreakpoints() {
  try {
    const raw = await sendGuarded('Show Break');
    const status = parseStatus(raw);
    const ok = isSuccess(status);
    return { ok, status, list: ok ? parseBreakList(raw) : null };
  } catch (err) {
    return { ok: false, status: null, list: null, error: err?.message ?? String(err) };
  }
}

// 모든 핸들러를 try/catch로 감싸 에러를 도구 결과로 반환(서버 크래시 방지).
// 도구 호출마다 세션 로그에 시작/종료(소요시간·1402 왕복 수)를 남긴다.
function tool(name, description, shape, handler) {
  server.tool(name, description, shape, async (args) => {
    const t0 = Date.now();
    const c0 = cmdSeq;
    const e0 = extCmdSeq;
    logLine(`tool ${name} ${clip(JSON.stringify(args ?? {}))}`);
    try {
      const res = await handler(args ?? {});
      const ext = extCmdSeq - e0;
      logLine(`tool ${name} 완료 | ${Date.now() - t0}ms | 1402 ${cmdSeq - c0}회${ext ? ` · 확장 경유 ${ext}회` : ''}`);
      return res;
    } catch (err) {
      logLine(`tool ${name} 실패 | ${Date.now() - t0}ms | ${err?.message ?? String(err)}`);
      if (err?.code === 'PROJECT_TARGET_REQUIRED') {
        return textResult({ ok: false, error: err.code, detail: err.message, sent: false, outcome: SEND_OUTCOME_NOT_SENT });
      }
      return {
        content: [{ type: 'text', text: `ERROR (${name}): ${err?.message ?? String(err)}` }],
        isError: true,
      };
    }
  });
}

/**
 * 프로젝트명 인자. 제어기 콘솔 명령(Compile/Load/Start/Unload)은 인자를 공백으로 구분하고 인용 문법이
 * 없으므로(Brooks 문서) 공백·제어 문자가 든 이름은 명령이 끊긴다 — 보내기 전에 오류로 돌려준다
 * (확장의 controller/projects/projectNameGuard.ts와 같은 규칙).
 */
// ── 세션 대상 프로젝트 (2026-08-31 개선안 §18·§19, 2026-09-10 개선안 §3) ────
// 종전에는 프로젝트명 인자를 생략하면 환경변수 기본값(GPL_PROJECT)으로 떨어졌고, 확장 명령(gpl.deploy 등)은
// 아예 대상 인자를 받지 못해 QuickPick 이 열렸다. 한 작업 세션의 대상은 하나로 고정되는 것이 정상이므로
// 영구 기본값은 두지 않고 `project_target` 로 한 번 정하면 이후 모든 도구가 같은 대상을 쓴다. 우선순위: 인자 > 세션 대상.
//
// 대상의 canonical identity 는 **폴더 경로**다(2026-09-10 개선안 §3.1). 같은 `ProjectName` 이 여러 과제 폴더에
// 복제돼 있는 실제 배치(`Antibody/projects/MergeCode`, `Binder/projects/MergeCode` …)에서 이름만으로는 특정할 수
// 없기 때문이다. 이름은 1402 콘솔 명령의 인자로만 쓴다(`Compile <name>` — 제어기는 경로를 모른다).
//
// **해석(resolve)과 고정(target 설정)을 분리한다**(§3.2): 확장이 `PROJECT_AMBIGUOUS`/`PROJECT_NOT_FOUND` 를
// 돌려주면 세션 대상은 **바뀌지 않는다**. 종전 구현은 확장이 애매하다고 답해도 요청받은 이름을 그대로 세션에
// 박아 넣어, 이후 도구가 "확정되지 않은 대상"을 확정된 것처럼 썼다.
let sessionTarget = null;   // { project, dir, verified, via } | null

/** 세션 대상을 확정한다. dir 가 있으면 canonical identity 로 함께 기억한다. */
function setSessionTarget(project, { dir = null, verified = false, via = null } = {}) {
  const name = typeof project === 'string' && project.trim() ? project.trim() : null;
  if (!name) return;
  sessionTarget = { project: name, dir: dir || null, verified: verified === true, via };
}

/** 이 세션의 대상 프로젝트가 어디서 왔는지 — 응답에 실어 "왜 이 프로젝트가 쓰였지"를 추론하지 않게 한다(§27). */
function targetProjectInfo(explicit) {
  const name = (explicit && explicit.trim()) || sessionTarget?.project || null;
  const source = (explicit && explicit.trim()) ? 'argument' : sessionTarget ? 'session-target' : 'unresolved';
  return { project: name, source };
}

const proj = (p) => {
  const resolved = projectForCommand(p, sessionTarget);
  if (!resolved.ok) { throw taggedError(resolved.detail, SEND_OUTCOME_NOT_SENT, { code: resolved.error }); }
  const name = resolved.project;
  if (/[\s\u0000-\u001F\u007F]/u.test(name)) {
    throw taggedError(
      `프로젝트명 '${name}'에 공백/제어 문자가 있어 제어기 명령을 보내지 않았습니다 — ` +
      '제어기 콘솔 명령은 인자를 공백으로 구분하므로 이름이 끊깁니다. Project.gpr의 ProjectName을 공백 없는 이름으로 바꾸세요.',
      SEND_OUTCOME_NOT_SENT,
    );
  }
  return name;
};

/**
 * 중단점 도구의 입력 위치를 제어기가 받는 표기로 바꾼다. `show_threads`/`run_to_line`/`step_thread` 가 돌려주는
 * `file:"PaL/Data_Store.gpl", project:"App"` 를 그대로 넣을 수 있게, 첫 구간이 **그 프로젝트의 ProjectLibrary** 일 때만
 * `project:PaL, file:Data_Store.gpl` 로 풀어 쓴다(libraryLocation.js). 라이브러리 목록은 확장(로컬 .gpr)에서 얻으며,
 * 확장 브리지가 없거나 못 읽으면 입력을 그대로 쓴다(추측하지 않는다).
 * @returns {Promise<{ project: string, file: string, rewrittenFrom?: { project: string, file: string } }>}
 */
async function resolveBreakpointLocation(file, project) {
  const name = proj(project);
  if (!/[\\/]/.test(file)) return { project: name, file };
  let libraries = [];
  let nested = [];
  try {
    const res = await callExtension('gpl.ai.debug.projectLibraries', { projectName: name }, { timeoutMs: 8_000 });
    if (res?.ok && res.result?.ok !== false && Array.isArray(res.result?.libraries)) libraries = res.result.libraries;
    if (res?.ok && Array.isArray(res.result?.nestedLibraries)) nested = res.result.nestedLibraries;
  } catch { /* 브리지 없음 — 입력 그대로 */ }
  // 중첩 라이브러리(ProjectLibrary="Lib\Core\Log")의 소스는 제어기가 Set Break 대상으로 지정하지 못한다 — 보내지 않는다(libraryLocation.js 실측).
  const nestedLibrary = nestedLibraryOf(file, nested);
  if (nestedLibrary) return { project: name, file, nestedLibrary };
  const split = splitLibraryQualifiedFile(file, libraries);
  if (!split) return { project: name, file };
  return { project: split.project, file: split.file, rewrittenFrom: { project: name, file } };
}

/** 중첩 라이브러리 위치에 대한 거부 응답 — 제어기에 보내지 않았다(not-sent). */
function nestedLibraryRefusal(loc, line) {
  const top = String(loc.nestedLibrary).split('/')[0];
  return {
    ok: false,
    sent: false,
    refused: 'nested-library-unaddressable',
    file: loc.file,
    line,
    nestedLibrary: loc.nestedLibrary,
    detail: `이 파일은 중첩 라이브러리(ProjectLibrary="${String(loc.nestedLibrary).replace(/\//g, '\\')}")의 소스다. 제어기의 Set Break 는 프로젝트 인자로 `
      + '/GPL 바로 아래 폴더 이름만 받아 중첩 라이브러리를 지정할 방법이 없다(2026-11-13 실측: 폴더명·ProjectName·경로 표기 24종 모두 -508/-205). '
      + '표기를 바꿔 재시도하지 말 것. Step into 로 들어가는 것은 된다.',
    remedy: `${top} 폴더 맨 위 Project.gpr 하나에 하위 폴더 소스를 ProjectSource="하위\\경로\\파일.gpl" 로 직접 등재하고 앱이 ProjectLibrary="${top}" 로 `
      + `참조하게 바꾸면(폴더 구조는 그대로) Set Break ${top} "하위\\경로\\파일.gpl"<줄> 이 걸린다 — 사용자에게 구조 변경을 제안할 것.`,
  };
}

/** 풀어 쓴 위치를 응답에 알린다(무엇이 실제로 전송됐는지 추론하지 않게). */
function withRewriteNote(result, loc) {
  if (!loc.rewrittenFrom) return result;
  return {
    ...result,
    locationRewritten: {
      from: loc.rewrittenFrom,
      to: { project: loc.project, file: loc.file },
      note: '<라이브러리>/<파일> 표기를 ProjectLibrary 프로젝트 이름 + 라이브러리 안 파일로 바꿔 보냈다.',
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Break/Step/Continue의 STATUS 0은 "접수"일 수 있다(접수≠완료 — 확장 waitForThreadPause와
 * 같은 근거). 실제 정지는 `Show Thread <thread>` 상세를 폴링해 정지 계열 상태
 * (Paused/Break/Error)로 확인한다. 이 확인을 서버가 내장하므로 호출측(AI)이 스텝/재개마다
 * show_thread를 따로 부를 필요가 없다 — MCP 왕복이 절반으로 준다.
 *
 * staleLocation: 직전 정지 위치. Step/Continue 접수 직후엔 제어기가 아직 움직이기 전이라
 * 옛 위치의 Paused가 관측될 수 있어, staleGraceMs 동안은 같은 위치의 Paused를 무시한다.
 */
async function waitForThreadPause(
  thread,
  { timeoutMs = 5000, pollMs = 150, staleLocation = null, staleGraceMs = 600 } = {},
) {
  const start = Date.now();
  const deadline = start + Math.max(0, timeoutMs);
  let last = null;
  for (;;) {
    const raw = await sendGuarded(`Show Thread ${thread}`);
    const detail = parseThreadDetail(raw);
    if (detail) {
      last = detail;
      if (PAUSED_STATES.has(detail.state)) {
        const isStale = staleLocation
          && Date.now() - start < staleGraceMs
          && detail.file === staleLocation.file
          && detail.fileLine === staleLocation.fileLine;
        if (!isStale) return { paused: true, detail };
      }
    }
    if (Date.now() >= deadline) return { paused: false, detail: last };
    await sleep(pollMs);
  }
}

/** 현재 스레드 상세(정지 위치 비교용 스냅샷). 실패해도 null로 계속 진행. */
async function snapshotThread(thread) {
  try {
    return parseThreadDetail(await sendGuarded(`Show Thread ${thread}`));
  } catch {
    return null;
  }
}

/**
 * 사전 상태 확인이 실패했을 때(조회 실패·파싱 실패·없는 쓰레드)의 거부 응답 — 실행을 재개하는 명령(Continue/Step/run_to_line)은
 * 정지를 확인했을 때만 보낸다. 모르면 보내지 않는다(하드 규칙 2: 간접 신호로 추정하지 않는다, §1-GZ — 종전엔 그냥 진행했다).
 */
function threadStateUnknownRefusal(thread, action) {
  return {
    ok: false, sent: false, refused: 'thread-state-unknown', thread,
    hint: `${action} 전에 'Show Thread ${thread}' 로 정지 상태를 확인하지 못했다(응답 없음·파싱 실패·없는 쓰레드). ` +
      'show_threads 로 쓰레드 이름과 상태를 확인한 뒤 다시 호출할 것.',
  };
}

const EVAL_LIMIT_RE = /\(-7(?:29|80)\)/;

/**
 * 변수 1회 평가 → 구조화 결과 `{ expression, ok, name, type, value, kind, members?, status, resolvedAs?, hint? }`.
 *  - 원문 재파싱을 없앤다(GitHub #24 ③). 파싱 실패 시에만 `data` 원문.
 *  - `Me.` 접두는 -712라 미리 벗긴다.
 *  - 프로퍼티 -780 자동 우회(GitHub #24 ④/#26): 마지막 요소가 식별자면 관례 백킹 필드 `m_<이름>`으로 재시도하고, 그것이
 *    -729(다른 클래스 프레임의 Private 점 표기)이며 부모 식이 있으면 부모 객체 덤프(프레임 무관, Private 포함)에서
 *    `.m_<이름>` 멤버 줄을 추출한다. 우회로 얻은 값은 `resolvedAs`에 출처를 표시한다.
 */
async function evalOne(thread, frame, expression) {
  const expr = String(expression).replace(/^Me\.(?=[A-Za-z_])/i, '');
  const cmd = (e) => `Show Variable -eval ${thread} ${frame} ${e}`;
  const r = await runCommand(cmd(expr));
  const out = { expression, ok: r.ok, status: r.status };
  const attach = (res, resolvedAs) => {
    const parsed = parseShowVariable(res.data);
    if (parsed) {
      out.name = parsed.name; out.type = parsed.type; out.value = parsed.value; out.kind = parsed.kind;
      if (parsed.members.length) out.members = parsed.members;
    } else {
      out.data = res.data;
    }
    if (resolvedAs) out.resolvedAs = resolvedAs;
  };
  if (r.ok) { attach(r); return out; }

  if (r.status.code === -780) {
    const lastDot = expr.lastIndexOf('.');
    const leaf = lastDot >= 0 ? expr.slice(lastDot + 1) : expr;
    const parent = lastDot > 0 ? expr.slice(0, lastDot) : null;
    if (/^[A-Za-z_]\w*$/.test(leaf)) {
      const backing = `m_${leaf}`;
      const backingExpr = parent ? `${parent}.${backing}` : backing;
      const r2 = await runCommand(cmd(backingExpr));
      if (r2.ok) { out.ok = true; out.status = r2.status; attach(r2, backingExpr); return out; }
      if (parent && r2.status.code === -729) {
        const dump = await runCommand(cmd(parent));
        const parsed = dump.ok ? parseShowVariable(dump.data) : null;
        const want = `.${backing.toLowerCase()}`;
        const m = parsed?.members.find((e) => e.name.toLowerCase().endsWith(want));
        if (m) {
          Object.assign(out, { ok: true, status: dump.status, name: m.name, type: m.type, value: m.value, kind: 'simple',
            resolvedAs: `${parent} 덤프의 ${m.name}` });
          return out;
        }
      }
    }
  }
  const hint = r.hint ?? (EVAL_LIMIT_RE.test(String(r.data)) ? statusHint(-780) : undefined);
  if (hint) out.hint = hint;
  if (r.data) out.data = r.data;
  return out;
}

/** 정지 직후 여러 변수를 한 번에 평가(관측 배치). 각 결과는 evalOne과 같은 구조. */
/** 세션 대상 기준으로 제어기 위치의 파일을 로컬에서 찾는다(없으면 null). */
function findLocalSource(project, file) {
  return localSourceCandidates(sessionTarget?.dir, project, file)
    .find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) ?? null;
}

/** 로컬 소스로 본 "요청 줄 ~ 정지 줄 사이가 빈 줄·주석뿐" 인가(run_to_line 의 다음 실행 줄 정지 판정). */
function stoppedAtNextExecutableLine(project, file, requestedLine, stopLine) {
  const p = findLocalSource(project, file);
  if (!p) return false;
  try { return onlyNonCodeBetween(fs.readFileSync(p, 'utf8'), requestedLine, stopLine); } catch { return false; }
}

/**
 * 지역 변수 목록 — 이름은 세션 대상의 로컬 소스(매개변수·Dim)에서, 값은 `Show Variable -eval` 로 하나씩(procedureLocals.js).
 * `Show Variable <thread> <frame>`(이름 생략)은 4.2K5 에서 -505 라 쓰지 않는다(2026-11-13 실측).
 */
async function listLocalsFromSource(thread, frame, stackText) {
  const loc = frameLocation(stackText, frame);
  if (!loc) return { ok: false, source: 'local-source', note: `Show Stack 에서 frame ${frame} 의 파일·줄을 찾지 못했다.` };
  const dir = sessionTarget?.dir;
  const file = findLocalSource(null, loc.file);
  if (!file) {
    return { ok: false, source: 'local-source', file: loc.file, line: loc.line,
      note: dir ? `세션 대상 폴더(${dir})와 그 형제 라이브러리에서 ${loc.file} 를 찾지 못했다 — evals 에 이름을 직접 줄 것.`
        : '세션 대상(project_target)이 없어 소스를 찾을 수 없다 — project_target 을 고정하거나 evals 에 이름을 직접 줄 것.' };
  }
  let found;
  try { found = localNamesAt(fs.readFileSync(file, 'utf8'), loc.line); } catch (err) { found = null; }
  if (!found) return { ok: false, source: 'local-source', file, line: loc.line, note: '그 줄을 품은 Sub/Function/Property 를 소스에서 찾지 못했다(로컬 소스가 제어기 것과 다를 수 있다).' };
  return { ok: true, source: 'local-source', file, line: loc.line, procedure: found.procedure, names: found.names,
    values: found.names.length ? await evalMany(thread, frame, found.names) : [],
    note: '이름은 로컬 소스의 매개변수·Dim, 값은 Show Variable -eval. 로컬 소스가 올린 것과 다르면 이름이 어긋날 수 있다.' };
}

async function evalMany(thread, frame, expressions) {
  const out = [];
  for (const expression of expressions) out.push(await evalOne(thread, frame, expression));
  return out;
}

/** 고전원 상태 — DataID 230 Power state(8~12 = 켜짐; 확장 robotAxes.readPowerState 와 같은 판정, identity.js). 실패/해석 불가면 null. */
async function probePowerEnabled() {
  const r = await runCommand(`pd ${POWER_STATE_DATAID}`, { timeoutMs: 4000 });
  return r.ok ? powerEnabledFromDataId(r.data) : null;
}

/** 제어기 정체(pd 110·114·109·101) — 연결(host:port)별 1회 캐시. 기대 serial 은 환경변수 GPL_EXPECTED_SERIAL(콤마 구분). */
const identityProbe = createIdentityProbe({
  key: () => `${currentHost()}:${currentPort()}`,
  expected: () => process.env.GPL_EXPECTED_SERIAL,
  readIdentity: async () => {
    const keys = Object.keys(IDENTITY_DATAIDS);
    const batch = await runBatch(keys.map((k) => `pd ${IDENTITY_DATAIDS[k]}`), (c) => runCommand(c, { timeoutMs: 3000 }));
    return parseIdentity(Object.fromEntries(keys.map((k, i) => [k, batch.results[i]])));
  },
});

/** 쓰레드별 스택 사용량(`Show Thread -stack -web`, 읽기 전용) — { threads, warnings } 또는 { error }. */
async function probeStackUsage() {
  const r = await runCommand('Show Thread  -stack -web', { timeoutMs: 5000 });
  if (!r.ok) return { error: r.error ?? r.status };
  return buildStackReport(parseThreadList(r.data).threads);
}

/** ICMP 1회(best-effort). ping 미지원/실패면 alive:null. Windows ping은 "Destination host unreachable"에도 종료코드 0이라 TTL= 응답으로 판정. */
function pingOnce(host, timeoutMs = 2500) {
  const isWin = process.platform === 'win32';
  const args = isWin ? ['-n', '1', '-w', '1000', host] : ['-c', '1', '-W', '1', host];
  const t0 = Date.now();
  return new Promise((resolve) => {
    try {
      execFile('ping', args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        const alive = isWin ? /TTL=/i.test(String(stdout || '')) : !err;
        resolve({ alive, ms: Date.now() - t0 });
      });
    } catch {
      resolve({ alive: null, ms: Date.now() - t0 });
    }
  });
}

/**
 * 1402 접속 실패를 **관측 / 추론 / 확신도**로 갈라 돌려준다(GitHub #24 ②, #22 사고 교훈, 2026-08-31 개정).
 *
 * 종전 판정 문장은 `ECONNREFUSED` 하나로 '제어기 소프트웨어 다운/재시작 중'을 단정했다. 실측 2026-08-31:
 * Unload 타임아웃 뒤 약 2.5분간 refused 였다가 재부팅 없이 복귀했다(복귀 직후 ErrorLog/Show Thread/Show Memory
 * 모두 STATUS 0). 즉 refused 는 "지금 새 연결을 만들 수 없다"는 관측일 뿐이고, 제어기 런타임 상태는 이것만으로
 * 확정할 수 없다. `controllerHealth` 는 이 프로브만으로는 절대 'healthy' 가 되지 않는다 — 살아 있음의 증거는
 * 명령의 `<STATUS>` 응답이다(확장 controller/connection/reachability.ts assessReachability 와 같은 규칙).
 *
 * 전원 재투입·재부팅 같은 강한 권고는 만들지 않는다 — 여러 독립 증거를 종합해야 하는 판단이다.
 */
async function probeReachability(err) {
  // 브리지 경유 실패는 code 가 없고 메시지에만 errno 가 있다 — 메시지에서도 찾는다.
  const msg = String(err?.message ?? '');
  const code = err?.code
    ?? (/\bECONNREFUSED\b/.test(msg) ? 'ECONNREFUSED' : /timed out/i.test(msg) ? 'ETIMEDOUT' : undefined);
  const [icmp, localRows, routeProbe] = await Promise.all([pingOnce(currentHost()), localSocketOwners(currentHost(), currentPort()), routeLookup(currentHost())]);
  // 이 PC 의 어느 프로세스가 같은 포트를 잡고 있는지(§1-EU) — 확장 인스턴스 pid 는 presence 에서, 나머지는 foreign.
  const localConnections = summarizeLocalConnections(localRows, {
    selfPid: process.pid,
    extensionPids: listExtensionInstances(undefined, {}).map((p) => p.pid).filter((p) => Number.isInteger(p)),
  });
  // 명령 콘솔이 거부되면 FTP 220 배너와 런타임 콘솔 접속을 본다(2026-10-23) — 핸드셰이크만, 명령 전송 없음(모션 게이트 무관).
  let services = null;
  if (code === 'ECONNREFUSED') {
    const [ftp, runtimeConsole] = await Promise.all([
      tcpBannerProbe(currentHost(), FTP_PORT, 3000),
      tcpBannerProbe(currentHost(), RUNTIME_CONSOLE_PORT, 2000).then((r) => r.state),
    ]);
    services = { ftp, runtimeConsole };
  }
  return {
    tcp1402: false,
    error: code ?? String(err?.message ?? err),
    icmp,
    ...classifyReachability({
      host: currentHost(), code, icmpAlive: icmp.alive, localConnections, routeProbe, services,
      priorDisruptive: lastDisruptiveFailure,
    }),
  };
}

const FTP_PORT = 21;
const RUNTIME_CONSOLE_PORT = parseInt(process.env.GPL_CONSOLE_PORT || '1403', 10);

/**
 * TCP 접속 후 서버가 먼저 보내는 첫 줄(FTP 220 배너)만 읽고 닫는다 — 명령을 보내지 않는다.
 * 런타임 콘솔처럼 배너가 없는 포트는 열렸는지만 본다(state). 확장 reachability.probeTcpBanner 와 같은 동작.
 */
function tcpBannerProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    let connected = false;
    let buf = '';
    const finish = (state) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.on('error', () => {});
      socket.destroy();
      const banner = buf.split(/\r?\n/)[0].trim();
      resolve(banner ? { state, banner } : { state });
    };
    const timer = setTimeout(() => finish(connected ? 'open' : 'timeout'), timeoutMs);
    socket.once('connect', () => { connected = true; });
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      if (buf.includes('\n') || buf.length > 512) finish('open');
    });
    socket.once('error', (e) => finish(connected ? 'open'
      : e?.code === 'ECONNREFUSED' ? 'refused'
        : /^(EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ENETDOWN)$/.test(e?.code ?? '') ? 'unreachable'
          : e?.code === 'ETIMEDOUT' ? 'timeout' : 'error'));
    socket.once('close', () => finish(connected ? 'open' : 'error'));
    socket.connect({ host, port, ...(net.isIPv4(host) ? { family: 4 } : {}) });
  });
}

/**
 * OS 가 HOST 로 가는 경로(Find-NetRoute)와 그 IP 의 인터페이스별 ARP(Get-NetNeighbor), PC IPv4 주소들(Windows 전용).
 * 실패·비 Windows 는 null — "경로 불명" 으로 남는다. 읽기 전용이며 제어기에는 아무것도 보내지 않는다.
 */
function routeLookup(host, timeoutMs = 6000) {
  if (process.platform !== 'win32' || !net.isIPv4(host)) return Promise.resolve(null);
  const script = '$ErrorActionPreference = \'SilentlyContinue\'; '
    + `$r = Find-NetRoute -RemoteIPAddress '${host}' | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_NetIPAddress' } | Select-Object -First 1; `
    + '$route = $null; if ($r) { $route = [pscustomobject]@{ interfaceAlias = [string]$r.InterfaceAlias; interfaceIndex = [int]$r.InterfaceIndex; sourceAddress = [string]$r.IPAddress } }; '
    + `$n = @(Get-NetNeighbor -IPAddress '${host}' | Select-Object InterfaceAlias, InterfaceIndex, LinkLayerAddress, @{ n = 'State'; e = { [string]$_.State } }); `
    + '$a = @(Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceAlias, InterfaceIndex, IPAddress, PrefixLength); '
    + '[pscustomobject]@{ route = $route; neighbors = $n; addresses = $a } | ConvertTo-Json -Compress -Depth 4';
  return new Promise((resolve) => {
    try {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: timeoutMs, windowsHide: true }, (e, stdout) => {
        if (e) return resolve(null);
        try { resolve(JSON.parse(String(stdout || '').trim())); } catch { resolve(null); }
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * 이 PC 에서 `host:port` 로 맺어진 TCP 연결과 소유 프로세스(Windows: Get-NetTCPConnection + Get-Process).
 * 조회 실패·비 Windows 는 null(측정 못 함) — 빈 배열(연결 없음)과 구분한다. 읽기 전용이며 제어기에는 아무것도 보내지 않는다.
 */
function localSocketOwners(host, port, timeoutMs = 4000) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const safeHost = String(host).replace(/[^A-Za-z0-9.:_-]/g, '');
  const script = `Get-NetTCPConnection -RemoteAddress '${safeHost}' -RemotePort ${Number(port) | 0} -ErrorAction SilentlyContinue | ForEach-Object { `
    + '$p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; '
    + '[pscustomobject]@{ pid = [int]$_.OwningProcess; process = $p.ProcessName; state = [string]$_.State; localPort = [int]$_.LocalPort } } '
    + '| ConvertTo-Json -Compress';
  return new Promise((resolve) => {
    try {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(null);
        const text = String(stdout || '').trim();
        if (!text) return resolve([]);
        try {
          const parsed = JSON.parse(text);
          resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

/** 정지 확인 결과를 도구 응답용 위치 요약으로 변환. */
function locationOf(detail) {
  if (!detail) return undefined;
  return {
    state: detail.state,
    file: detail.file || undefined,
    line: detail.fileLine || undefined,
    process: detail.process || undefined,
    procLine: detail.procLine || undefined,
    project: detail.project || undefined,
  };
}

// 연속 스텝 감시: 같은 스레드에 스텝만 반복하는 것은 LLM 에이전트의 알려진 낭비
// 패턴(unproductive loop)이다. 금지하지는 않되, 임계 이상이면 응답에 넛지를 실어
// run_to_line/정적 분석으로 전환을 유도한다.
const STEP_STREAK_NUDGE_AT = 3;
const stepStreak = { thread: null, count: 0 };
function noteStep(thread) {
  stepStreak.count = stepStreak.thread === thread ? stepStreak.count + 1 : 1;
  stepStreak.thread = thread;
  return stepStreak.count;
}
function resetStepStreak() {
  stepStreak.thread = null;
  stepStreak.count = 0;
}

// ── 기본/에스케이프 ───────────────────────────────────────────────────────
// 배치(GitHub #16): commands 배열을 받아 서버 직렬 큐에서 **순차** 실행하고 결과 배열을 한 번에 돌려준다(MCP 왕복 N→1 —
// 호출당 고정 오버헤드 ≈1.5 s가 제어기 왕복 13~85 ms의 100배라 병목은 호출 횟수였다). 각 항목은 runCommand → sendGuarded를
// 그대로 거치므로 배포 잠금 가드(Compile/Start/Load/Unload 대기·거부)가 항목별로 적용된다. 단건(command)은 종전 응답과 동일.
tool('controller_command',
  '임의의 1402 콘솔 명령을 그대로 전송한다(에스케이프 해치). 구조화 도구로 안 되는 명령에만 사용. ' +
  `단건은 command, 여러 명령은 commands(1~${BATCH_MAX}개) — 둘 중 정확히 하나만 지정. 배치는 서버가 순서대로 순차 실행해(1402 단일 채널, 병렬 없음) ` +
  '결과 배열 {count, okCount, failCount, stoppedAt?, results:[{index, command, status, ok, data, hint?, error?}]}를 한 번에 돌려준다 — ' +
  'DataID/상태 항목 여러 개 조회는 호출 1회로 끝낼 것(호출당 고정 오버헤드 ≈1.5 s). 항목별로 기존 안전 규칙(배포 잠금 가드: Compile/Start/Load/Unload 대기·거부)이 ' +
  '그대로 적용되고, 타임아웃/연결 오류 항목은 {ok:false, error}로 기록된다. stopOnError=true면 첫 실패(ok=false 또는 오류)에서 멈추고 stoppedAt(인덱스)을 준다(기본: 계속). ' +
  'DataID 조회는 read_dataids가 값을 구조화해 주므로 그쪽을 우선할 것. ' +
  '같은 부팅에서 그룹(ProjectStart 없는 .gpr) Compile 뒤의 `Unload`(-all 포함)는 보내지 않고 `refused:"unload-after-group-compile"` 로 돌아온다 — ' +
  '이 조합은 6번 중 6번 명령 콘솔을 끊었고 재부팅이 필요했다. **사용자에게 위험을 알리고 동의를 받은 뒤에만** `confirm:true` 로 다시 보낼 것.',
  {
    command: z.string().optional().describe('보낼 콘솔 명령 한 줄(단건). commands와 동시 지정 불가'),
    commands: z.array(z.string()).min(1).max(BATCH_MAX).optional()
      .describe(`순차 실행할 명령 목록(1~${BATCH_MAX}개, 빈 항목 불가). command와 동시 지정 불가`),
    stopOnError: z.boolean().optional().describe('배치 전용: true면 첫 실패 항목에서 중단(기본 false=끝까지 계속)'),
    confirm: z.boolean().optional()
      .describe('Unload 전용: 그룹 Compile 뒤 Unload 위험을 사용자가 알고 동의했음을 단언(refused:"unload-after-group-compile" 를 받은 뒤, 동의를 받았을 때만 true)'),
  },
  async ({ command, commands, stopOnError, confirm }) => {
    const input = normalizeCommandInput({ command, commands });
    const opts = confirm === true ? { confirmUnloadRisk: true } : undefined;
    if (input.mode === 'single') return textResult(await runUserCommand(input.command, opts)); // 종전 필드 + 전체 정지 때 취소 operationId
    return textResult(await runBatch(input.commands, (c) => runUserCommand(c, opts), { stopOnError: !!stopOnError }));
  });

tool('read_dataids',
  '파라미터 DB(DataID) 여러 개를 한 번에 읽는다 — `pd <id>`는 파라미터 DB 읽기(읽기 전용, 값 변경 없음; 쓰기 `pc`는 제공하지 않음). ' +
  '각 id를 서버 직렬 큐에서 순차 조회해 {id, ok, status, description, meta, values, raw}로 구조화한다(실측 형식 ' +
  '`2703, 1, 1, 0, "100% Cartesian accels in (mm or deg)/sec^2" = 1200, 400, 0` → meta [1,1,0], values ["1200","400","0"]; values는 원문 토큰이라 문자열 값은 따옴표 유지). ' +
  'DataID를 하나씩 controller_command로 읽지 말고 이 도구 1회로 끝낼 것(호출당 고정 오버헤드 ≈1.5 s, GitHub #16). 파싱 실패 시에도 raw는 채워지고 ok는 STATUS 기준.',
  {
    ids: z.array(z.number().int().min(0)).min(1).max(100).describe('DataID 목록(1~100개), 예: [2703, 2704, 2705]'),
    hex: z.boolean().optional()
      .describe('true면 `pdx`로 읽어 정수를 16진수로 표시한다(공식 문서: Pdx = hexadecimal). 비트마스크 DataID(예: 2003 Axis mask)에 유용'),
    unit: z.number().int().optional().describe('unit 번호(문서상 생략 시 1). 지정하면 `pd <id>, <unit>` 형태로 보낸다'),
    unit2: z.number().int().optional().describe('sub unit 번호(문서상 생략 시 1, 거의 쓰이지 않음). unit과 함께 지정할 것'),
    arrayIndex: z.number().int().optional().describe('배열 인덱스(문서상 생략/0 = 전체 값 표시)'),
    node: z.number().int().optional()
      .describe('서보 네트워크 노드 번호 — 문서가 테스트/디버깅 용도로 명시. 지정하면 그 노드에서 명령을 수행한다'),
  },
  async ({ ids, hex, unit, unit2, arrayIndex, node }) => {
    // 공식 문서 구문: `Pd dataid, unit, unit2, array_index, node` (Pdx는 정수를 16진수로 표시).
    // 뒤쪽 인자를 쓰려면 앞 인자가 필요하므로 지정된 가장 뒤 인자까지 기본값(unit 1 / unit2 1 / index 0)으로 채운다.
    const verb = hex ? 'pdx' : 'pd';
    const tail = [];
    if (node !== undefined) {
      tail.push(unit ?? 1, unit2 ?? 1, arrayIndex ?? 0, node);
    } else if (arrayIndex !== undefined) {
      tail.push(unit ?? 1, unit2 ?? 1, arrayIndex);
    } else if (unit2 !== undefined) {
      tail.push(unit ?? 1, unit2);
    } else if (unit !== undefined) {
      tail.push(unit);
    }
    const suffix = tail.length ? `, ${tail.join(', ')}` : '';
    const batch = await runBatch(ids.map((id) => `${verb} ${id}${suffix}`), (c) => runCommand(c));
    const results = batch.results.map((r, i) => {
      const id = ids[i];
      const item = { id, ok: r.ok };
      if (r.status) item.status = r.status;
      if (r.error) item.error = r.error;
      const parsed = r.ok && r.data ? parseDataIdResponse(r.data) : null;
      if (parsed) {
        item.description = parsed.description;
        item.meta = parsed.meta;
        item.values = parsed.values;
        if (parsed.id !== id) item.note = `응답의 id(${parsed.id})가 요청(${id})과 다르다 — raw 확인`;
      }
      item.raw = r.data ?? null;
      if (r.hint) item.hint = r.hint;
      return item;
    });
    return textResult({ count: batch.count, okCount: batch.okCount, failCount: batch.failCount, results });
  });

tool('get_session_log',
  '이 MCP 세션의 도구 호출/1402 명령 로그(타임스탬프·소요시간·STATUS·도구별 왕복 수)를 반환한다. ' +
  '왕복 낭비 자가 점검과 사용자 공유용. 같은 내용이 로그 파일에도 기록된다.',
  { tail: z.number().int().min(1).max(2000).optional().describe('마지막 N줄(기본 200)') },
  async ({ tail }) => textResult({
    server: BUILD,
    logFile: LOG_FILE,
    hint: LOG_FILE ? `사용자는 PowerShell에서 'Get-Content "${LOG_FILE}" -Wait'로 실시간 관찰 가능` : '파일 로그 비활성(링버퍼만)',
    entries: logRing.slice(-(tail ?? 200)),
  }));

// ── 자원 프로브(GitHub #22 가설 1: TCP 접속 churn → 스택 자원 고갈 관찰) ─────────────────────────
// 읽기 전용 3명령(Show Memory / Show Network -tcp / -mbuf)을 배치로 보내 parseResourceProbes로 구조화한다(원문 형식은 parse.js 주석 참조 —
// 2026-08-25 실측 1회분 기준, 다른 펌웨어는 미확정이라 매칭 실패 필드는 null·raw 동봉). 직전 tcp 샘플(accepted, 시각)을 서버 메모리에
// 보관해 acceptedPerSec(접속 churn 증가율)를 계산한다 — 첫 호출·재부팅(카운터 감소)·서버 재시작 직후는 null.
const RESOURCE_PROBE_COMMANDS = { memory: 'Show Memory', tcp: 'Show Network -tcp', mbuf: 'Show Network -mbuf' };
let lastTcpSample = null;
async function probeResources() {
  const keys = Object.keys(RESOURCE_PROBE_COMMANDS);
  const batch = await runBatch(
    keys.map((k) => RESOURCE_PROBE_COMMANDS[k]),
    (c) => runCommand(c, { timeoutMs: Math.min(TIMEOUT, 5000) }), // 실측 5~60 ms — 상태 요약이 프로브 때문에 오래 매달리지 않게
  );
  const texts = {};
  const errors = {};
  batch.results.forEach((r, i) => {
    texts[keys[i]] = r.ok ? r.data : null;
    if (!r.ok) errors[keys[i]] = r.error ?? r.status;
  });
  const parsed = parseResourceProbes(texts);
  const now = Date.now();
  if (parsed.tcp) {
    const sample = { accepted: parsed.tcp.accepted, at: now };
    parsed.tcp.acceptedPerSec = acceptedRate(lastTcpSample, sample);
    parsed.tcp.sampleIntervalSec = lastTcpSample ? Math.round((now - lastTcpSample.at) / 100) / 10 : null;
    if (sample.accepted != null) lastTcpSample = sample;
  }
  parsed.sampledAt = new Date(now).toISOString();
  if (Object.keys(errors).length) parsed.errors = errors;
  parsed.note = '형식은 GPL 4.2K5 실측(2026-08-25) 1회분 기준(다른 펌웨어 미확정) — 필드가 null이면 raw를 참고해 사용자에게 보고. ' +
    'tcp.acceptedPerSec는 이 서버의 직전 detail 호출 대비 accept 카운터 증가율(첫 호출 null) — 접속 churn 관찰용(GitHub #22 가설 1).';
  return parsed;
}

/** 배포 잠금(VS Code 확장이 업로드/배포 중이면 존재) — 있으면 Compile/Start는 대기·거부된다. */
function deployLockInfo() {
  const lock = readDeployLock(currentHost());
  return lock
    ? { holder: lock.owner, stage: lock.stage, since: new Date(lock.since).toISOString(), describe: describeDeployLock(lock) }
    : null;
}

tool('controller_status',
  '제어기 상태 요약 1회: 연결(1402 도달성)·스레드 상태별 개수와 정지 스레드 위치·고전원(pd 230)·제어기 정체 controllerIdentity(serial·ID·이름·모델; GPL_EXPECTED_SERIAL 과 다르면 identityMismatch)·배포 잠금·서버 빌드. ' +
  'clock={controller, pc, offsetSec(제어기 − PC), uncertaintySec, pcTimeZone}는 읽기 전용 `date` 1회 조회(실패하면 clock.ok:false, 상태 조회는 계속) — 맞추려면 sync_controller_clock. ' +
  '연결 실패 시 응답은 **관측(observations)과 추론(assessment)을 분리**해 돌려준다 — observations는 icmp/tcp1402/route(측정값), ' +
  'assessment는 {state, confidence, alternativeExplanations, controllerCrashConfirmed}, controllerHealth는 런타임 상태다. ' +
  '**1402 실패만으로 제어기 다운·전원 재투입을 결론내지 말 것** — controllerHealth.state="unconfirmed"는 "모른다"는 뜻이고, ' +
  'ECONNREFUSED는 채널 교란 명령(Unload/Load/Compile/Start) 뒤의 일시적 사용 불가일 수 있다(실측 2026-08-31: 약 2.5분 뒤 재부팅 없이 복귀). ' +
  'recommendedAction을 그대로 따를 것(단명 연결 반복 금지). ' +
  'detail=true면 스레드 전체 목록(compact)·최근 ErrorLog 10줄·resources(읽기 전용 Show Memory / Show Network -tcp / -mbuf를 구조화: ' +
  'memory.freeMb/usedMb/segments, tcp.accepted/established/closed + acceptedPerSec, mbuf.total/free/clusters/clustersFree/drops/waits/drains)를 덧붙인다. ' +
  'acceptedPerSec는 제어기 TCP accept 카운터의 직전 호출 대비 증가율로 접속 churn을 관찰하는 값(GitHub #22 가설 1 검증용) — 첫 호출은 null, ' +
  '원문 형식은 실측 1회분 기준이라 파싱 실패 필드는 null이며 raw를 참고. 시뮬레이션/실기 판별 명령은 실측 확인 전이라 simulation은 항상 null — 사용자에게 확인할 것.',
  { detail: z.boolean().optional().describe('true면 스레드 전체 목록(compact)·최근 ErrorLog 10줄·resources(메모리/TCP/mbuf 자원 프로브) 포함') },
  async ({ detail }) => {
    await currentBridge({ force: true });
    const base = { host: currentHost(), port: currentPort(), server: BUILD, deployLock: deployLockInfo(), transport: transportInfo() };
    let raw;
    try {
      raw = await sendGuarded('Show Thread -web');
    } catch (err) {
      // 보내지 않은 실패(창 미연결·브리지 주소 불일치)는 접속을 시도하지 않았으므로 도달성 프로브·host-unreachable 로 적지 않고 원인 이름 그대로 낸다.
      const cause = preSendCauseOf(err);
      if (cause) {
        return textResult({
          ...base,
          ok: false,
          connected: false,
          channel: { port: currentPort(), state: cause.state, lastError: { kind: cause.state, message: String(err?.message ?? err) } },
          assessment: { state: cause.state, confidence: 'high', alternativeExplanations: [], controllerCrashConfirmed: false },
          controllerHealth: { state: 'unknown', reason: '명령을 보내지 않았다(not-sent) — 제어기 상태는 관측되지 않았다.' },
          recommendedAction: cause.state === 'extension-disconnected' ? `call connect_controller — ${cause.nextStep}` : `ask-user — ${cause.nextStep ?? cause.detail}`,
          verdict: cause.detail,
          hostMismatch: base.transport.hostMismatch ?? null,
          hint: `${cause.detail} ${cause.nextStep ?? ''} 이 조회의 전송 결과: ${sendOutcomeOf(err)}.`.trim(),
        });
      }
      const reachable = await probeReachability(err);
      const sendOutcome = sendOutcomeOf(err);
      return textResult({
        ...base,
        ok: false,
        // connected=false 는 "이 조회가 1402 채널을 쓸 수 없었다"는 뜻이다. 제어기 상태는 controllerHealth 를 볼 것.
        connected: false,
        channel: { port: currentPort(), state: reachable.assessment.state, lastError: { kind: reachable.error, message: String(err?.message ?? err) } },
        observations: reachable.observations,
        assessment: reachable.assessment,
        controllerHealth: reachable.controllerHealth,
        recommendedAction: reachable.recommendedAction,
        verdict: reachable.verdict,
        // 배포 잠금이 있으면 "확장이 지금 제어기와 작업 중" 이 1402 거부의 1순위 원인 후보다(개선 요청 §4) —
        // 사용자가 창에서 Upload & Start 를 하는 동안 MCP 조회가 거부되는 것은 제어기 이상이 아니다.
        likelyCause: base.deployLock
          ? `확장이 배포/업로드 중(${base.deployLock.describe}) — 그동안 1402 가 거부되거나 큐가 막힐 수 있다. operation_status 로 끝나길 기다린 뒤 다시 조회할 것.`
          // 확장이 다른 IP 에 붙어 있으면 이 직접 접속의 실패는 "그 IP 에 제어기가 없거나 다른 장치" 일 가능성이 1순위다(§1-ES).
          : base.transport.hostMismatch
            ? `${hostMismatchFix(base.transport.hostMismatch)} 이 조회는 GPL_HOST(${currentHost()})로 직접 접속한 결과라 제어기 상태의 근거가 아니다.`
            : null,
        hostMismatch: base.transport.hostMismatch ?? null,
        // 실패가 확장 창 쪽(브리지 미수거·확장 세션 전송 실패)인지 제어기 1402 쪽인지 가른다(§1-EO) —
        // 종전에는 창이 바빠 요청을 못 집어 가도 직접 접속의 ECONNREFUSED 만 보여 제어기 이상처럼 읽혔다.
        bridge: err?.via === 'extension-bridge'
          ? {
            error: err.bridgeError ?? null,
            requestId: err.requestId ?? null,
            extensionInstanceId: base.transport.consoleRoute?.extensionInstanceId ?? null,
            hint: err.bridgeError === 'bridge-timeout'
              ? '확장 창이 요청을 집어 가지 않았다(브리지 순차 큐가 앞선 요청에 막혔을 가능성) — 제어기 상태가 아니라 창 상태다. operation_status·확장 Output [Bridge] 확인.'
              : '확장 세션에서 전송이 실패했다 — 확장 Output 의 [Command] … (agent) 줄과 extension_status 의 connected 를 볼 것.',
          }
          : null,
        hint: `${reachable.verdict} ${err?.via === 'extension-bridge'
          ? '이 실패는 확장 창에서 났다(bridge 필드) — 1402 거부가 아니다.'
          : base.transport.using === 'extension-bridge'
            // 다른 로컬 프로세스가 포트를 잡고 있으면 "점유 아님" 으로 단정하지 않는다(§1-EU) — observations.localConnections 를 볼 것.
            ? (reachable.observations?.localConnections?.foreignOwners?.length
              ? '이 조회는 확장 세션을 통해 나갔지만 observations.localConnections 에 이 창이 아닌 로컬 프로세스의 ESTABLISHED 연결이 있다 — 그 점유가 1순위 원인 후보다.'
              : '이 조회는 확장 세션을 통해 나갔으므로 "VS Code가 1402를 점유해서 실패"가 아니다(observations.localConnections 에 다른 로컬 프로세스의 연결도 없다).')
            : `현재 직접 접속 경로다(${base.transport.reason}). VS Code에서 확장이 실행 중이면 extension_status로 브리지를 켜 같은 세션을 쓸 수 있다.`} `
          + `이 조회의 전송 결과: ${sendOutcome}. 제어기 다운/전원 재투입을 결론내지 말고 recommendedAction 을 따를 것.`,
      });
    }
    const status = parseStatus(raw);
    const { threads } = parseThreadList(raw);
    const powerEnabled = await probePowerEnabled();
    const result = {
      ...base, ok: isSuccess(status), connected: true, status, powerEnabled, simulation: null,
      threads: summarizeThreads(threads),
      channel: { port: currentPort(), state: 'command-channel-open' },
      observations: { tcp1402: 'open', statusResponse: true },
      // <STATUS> 응답을 받았다 = 런타임이 명령을 처리했다. 이것이 'healthy' 를 말할 수 있는 유일한 증거다.
      controllerHealth: { state: 'healthy', reason: 'Show Thread -web 에 <STATUS> 응답 — 런타임이 명령을 처리했다.' },
    };
    result.clock = await probeClock(); // 읽기 전용 date 1회 — 실패해도 상태 조회는 계속(clock.ok:false)
    Object.assign(result, await identityProbe.fields()); // controllerIdentity·identityMismatch(기대 serial 설정 시)
    if (detail) {
      result.threadList = threads.map(compactThread);
      const log = await runCommand('ErrorLog -web ,10');
      result.errorLog = log.ok ? log.data.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : (log.error ?? log.status);
      result.resources = await probeResources(); // GitHub #22 — 자원 시계열이 상태 조회마다 자동으로 남게
      result.stackUsage = await probeStackUsage(); // 쓰레드별 스택 최대 사용량·한도 대비 %(90% 이상 경고)
    }
    return textResult(result);
  });

// ── VS Code 확장 연동 (Agent Bridge) ──────────────────────────────────────
tool('extension_status',
  'VS Code GPL 확장과의 브리지 상태: 확장 실행 여부·버전·pid·제어기 연결 상태·디버그 세션 여부와, 지금 1402 명령이 ' +
  '어느 경로로 나가는지(extension-bridge / direct-tcp). **"1402를 VS Code가 점유 중"이라고 추측하지 말고 이 도구로 확인할 것** — ' +
  '브리지가 켜져 있으면 MCP 명령이 확장의 같은 세션으로 나가므로 경쟁 자체가 없다. wake=true면 확장이 비활성 상태일 때 ' +
  'URI(code --open-url)로 활성화를 시도한다. available:false 에 `hostMismatch` 가 실려 오면 확장은 떠 있고 **이 MCP 의 GPL_HOST 와 ' +
  '다른 제어기 IP 에 연결된 것**이다 — 확장 재시작·wake 가 아니라 .mcp.json 의 GPL_HOST 를 고치고 /mcp 재연결(또는 Export 재실행)이 조치다.',
  { wake: z.boolean().optional().describe('확장이 감지되지 않을 때 VS Code URI로 깨우기 시도(기본 false)') },
  async ({ wake }) => {
    const b = await currentBridge({ force: true, wake: wake === true });
    const raw = readExtensionPresence(currentHost());
    const instances = b.instances ?? [];
    return textResult({
      host: currentHost(),
      transport: transportInfo(),
      bridgeMode: BRIDGE_MODE,
      presenceFile: b.presence?.file ?? raw.presence?.file ?? null,
      woken: b.woken ?? false,
      wakeError: b.wakeError ?? null,
      available: b.available,
      // 창이 여럿일 수 있다 — 이 도구는 "지금 명령이 나가는 창"을 보여 주고, 전체 목록은 extension_list 다(§21).
      instanceCount: instances.length,
      instances: instances.map((p) => ({
        extensionInstanceId: p.extensionInstanceId,
        pid: p.pid,
        workspace: p.workspace ?? null,
        connected: !!p.connected,
        leader: !!p.leader,
        bridgeHealth: bridgeHealthSummary(p),
      })),
      // 이 제어기(GPL_HOST)를 보는 창은 없지만 다른 IP 에 살아 있는 창(§1-ES). available:false 의 원인이 "확장 미실행" 인지
      // ".mcp.json 주소 불일치" 인지 여기서 갈린다 — null 이 아니면 확장 재시작·wake 는 소용없다.
      hostMismatch: b.hostMismatch ?? null,
      legacyPresenceOnly: b.legacy === true,
      bridgeHealth: bridgeHealthSummary(b.presence),
      nextStep: b.available
        ? (b.presence?.bridge?.bridgeStalled === true
          ? `확장 host는 살아 있지만 요청 큐가 ${b.presence.bridge.oldestPendingRequestAgeMs ?? '?'}ms 동안 수거되지 않았다. `
            + 'activeRequest와 pendingRequests를 확인하고, 장시간 작업이면 operation_status/wait_operation으로 결과를 기다릴 것. wake=true는 이미 실행 중인 host의 막힌 큐를 풀지 못한다.'
          : instances.length > 1
          ? `창이 ${instances.length}개다 — 1402 명령은 제어기에 연결된 창(transport.consoleRoute, 없으면 리더)으로 나가고, `
            + '배포/컴파일은 extension_resolve 로 대상 창을 특정할 것.'
          : 'extension_command로 확장 기능(Deploy·Quick Compile·브레이크포인트 동기화·진단 스냅샷 등)을 그대로 사용할 수 있다.')
        : bridgeHint(b),
    });
  });

tool('extension_list',
  '이 PC 에서 살아 있는 **VS Code 확장 인스턴스(창) 전부**를 나열한다(2026-09-10 개선안 §21). ' +
  '같은 제어기에 두 개 이상의 창이 붙어 있으면 배포/컴파일을 어느 창이 수행할지가 달라지므로, ' +
  '"확장이 하나뿐"이라고 가정하지 말고 이 도구로 확인할 것. 각 항목: extensionInstanceId · pid · workspace · ' +
  'workspaceFolders · connected(제어기 연결 — 1402 콘솔 명령은 이 창으로 나간다) · debugSessionActive · leader(레거시 큐 담당일 뿐, 콘솔 경로 기준이 아님). ' +
  '대상 창을 정하려면 extension_resolve 를 쓴다.',
  { allControllers: z.boolean().optional().describe('true면 다른 제어기를 보는 창까지 모두(기본 false — 이 제어기만)') },
  async ({ allControllers }) => {
    const instances = listExtensionInstances(allControllers === true ? undefined : currentHost(), {});
    const hostMismatch = allControllers === true || instances.length > 0
      ? null
      : describeHostMismatch(currentHost(), { projectDir: sessionTarget?.dir ?? undefined });
    return textResult({
      ok: true,
      host: currentHost(),
      count: instances.length,
      // 이 제어기를 보는 창은 없지만 다른 IP 에 살아 있는 창(§1-ES) — allControllers:true 면 목록 자체에 들어 있다.
      hostMismatch,
      extensions: instances.map((p) => ({
        extensionInstanceId: p.extensionInstanceId,
        pid: p.pid,
        extensionVersion: p.extensionVersion,
        workspace: p.workspace ?? null,
        workspaceFolders: p.workspaceFolders ?? [],
        controller: { ip: p.ip, port: p.port, connected: !!p.connected },
        debugSessionActive: !!p.debugSessionActive,
        leader: !!p.leader,
        heartbeatAgeMs: Date.now() - p.heartbeat,
        bridgeHealth: bridgeHealthSummary(p),
      })),
      transport: transportInfo(),
      hint: instances.length === 0
        ? (hostMismatch
          ? hostMismatchFix(hostMismatch)
          : '살아 있는 인스턴스가 없다 — VS Code 에서 확장이 활성화되지 않았거나 구버전이다(구버전은 extension_status 로 확인).')
        : instances.length === 1
          ? '창이 하나뿐이라 대상이 자명하다.'
          : '창이 여럿이다 — 배포 계열은 projectDir 로 대상 창을 특정할 것(extension_resolve). 임의로 고르지 않는다.',
    });
  });

tool('extension_resolve',
  '어느 VS Code 창(확장 인스턴스)이 이 작업을 수행해야 하는지 결정한다(§6). ' +
  '우선순위: 명시 extensionInstanceId → projectDir 를 품은 워크스페이스 → 제어기에 connected → 유일 후보. ' +
  '`extensionInstanceId` 를 주면 이 MCP 세션이 따를 창으로 **고정**한다(IP 가 다른 창이어도 됨 — .mcp.json 수정·/mcp 재연결 불필요, 다른 Claude 세션에는 영향 없음). `unpin:true` 로 푼다. ' +
  '**하나로 좁혀지지 않으면 임의로 고르지 않고** `{ok:false, error:"EXTENSION_AMBIGUOUS", candidates:[…]}` 를 돌려준다 — ' +
  '창을 하나만 남기라고 요구하지 말고 후보를 사용자에게 보여 주고 물을 것.',
  {
    projectDir: z.string().optional().describe('작업 대상 프로젝트 폴더 경로'),
    extensionInstanceId: z.string().optional().describe('창을 직접 지정 — **이 세션이 따를 창으로 고정**된다(다른 IP 의 창도 가능, 제어기 주소가 그 창을 따라간다)'),
    unpin: z.boolean().optional().describe('true 면 고정을 푼다(주소가 다시 자동 선택)'),
  },
  async ({ projectDir, extensionInstanceId, unpin }) => {
    if (unpin === true) {
      pinnedInstanceId = null;
      controllerAddress({ force: true });
      return textResult({ ok: true, pinned: null, transport: transportInfo() });
    }
    // 창을 직접 지정하면 IP 로 거르지 않는다 — 여러 창의 IP 가 서로 다를 때 .mcp.json·/mcp 없이 세션 대상을 바꾸는 경로다(11-10 #1).
    const r = resolveExtensionInstance(extensionInstanceId ? undefined : currentHost(), { instanceId: extensionInstanceId, projectDir: projectDir ?? sessionTarget?.dir ?? undefined });
    if (r.ok && extensionInstanceId) {
      pinnedInstanceId = r.instance.extensionInstanceId;
      const before = controllerAddress().host;
      const after = controllerAddress({ force: true });
      logLine(`  pin   이 세션의 확장 창 고정 ${pinnedInstanceId} (${r.instance.workspace ?? '?'}, ${r.instance.ip}) — 주소 ${before} → ${after.host}`);
    }
    if (!r.ok) {
      return textResult({
        ...r,
        recovery: {
          action: r.error === 'EXTENSION_AMBIGUOUS' ? 'RESOLVE_EXTENSION'
            : r.error === 'EXTENSION_HOST_MISMATCH' ? 'FIX_MCP_HOST' : 'NONE',
          retryCurrentCommand: false,
          detail: r.error === 'EXTENSION_AMBIGUOUS'
            ? 'projectDir 를 주거나 후보 중 하나의 extensionInstanceId 를 골라 다시 호출할 것.'
            : r.error === 'EXTENSION_HOST_MISMATCH'
              // 확장은 떠 있다 — wake 나 재시작을 요청하지 말고 .mcp.json 의 GPL_HOST 를 고치게 할 것(§1-ES).
              ? r.detail
              : 'VS Code 에서 확장이 활성화됐는지 확인할 것(extension_status wake=true).',
        },
      });
    }
    return textResult({
      ok: true,
      via: r.via,
      pinned: pinnedInstanceId,
      controllerHost: controllerAddress().host,
      extension: {
        extensionInstanceId: r.instance.extensionInstanceId,
        pid: r.instance.pid,
        workspace: r.instance.workspace ?? null,
        workspaceFolders: r.instance.workspaceFolders ?? [],
        connected: !!r.instance.connected,
        leader: !!r.instance.leader,
      },
    });
  });

// ── 창 연결 (2026-12-10, inbox 12-03 · 12-09) ─────────────────────────────
// 확장 창이 제어기에 연결돼 있지 않으면 배포는 일시 접속으로 되지만 Start·조회는 `extension-disconnected` 로 막혔고, AI 는 사용자에게
// 연결 버튼을 눌러 달라고 해야 했다. 이 도구는 확장의 비대화형 연결(gpl.ai.debug.connect = gpl.controller.connect 의 인자 있는 형)을 부른다.
// 인자 없는 `gpl.controller.connect` 는 사람용 입력 상자(IP 입력 → 저장 QuickPick)를 띄우고 아무도 답하지 않으면 취소된다.

/** 창(instanceId)을 거쳐 pd 110·114·109·101 을 읽어 identity 로 — 연결 직후 **그 창이 붙은** 제어기를 확인한다(콘솔 경로가 다른 창일 수 있어 직접 지정). */
async function readIdentityViaWindow(instanceId) {
  const results = {};
  for (const [key, id] of Object.entries(IDENTITY_DATAIDS)) {
    try {
      const res = await callExtensionCommand(currentHost(), 'gpl.controller.sendCommand', { command: `pd ${id}`, timeoutMs: 3000 }, { timeoutMs: 10_000, instanceId });
      const raw = res?.ok && typeof res.result?.raw === 'string' ? res.result.raw : null;
      results[key] = raw ? { ok: isSuccess(parseStatus(raw)), data: extractData(raw) } : { ok: false };
    } catch {
      results[key] = { ok: false };
    }
  }
  return parseIdentity(results);
}

tool('connect_controller',
  'VS Code 확장 창을 제어기 명령 콘솔에 **비대화형으로 연결**한다 — 창이 `connected:false`(`extension-disconnected`·not-sent)일 때 사용자에게 연결 버튼을 눌러 달라고 하지 말고 이것을 쓴다. ' +
  '내부는 확장의 `gpl.ai.debug.connect`(= `gpl.controller.connect` 의 인자 있는 형)다. **인자 없는 `gpl.controller.connect` 는 사람용 입력 상자를 띄우므로 AI 는 extension_command 로 부르지 않는다.** ' +
  '`host` 생략 = 창의 마지막 대상(launch.json·설정 순). **창의 마지막 대상이 이 MCP 의 GPL_HOST 와 다르면 다른 장비일 수 있으니 host 를 명시해 부르고**, 장비를 확인하려면 `expectSerial` 을 준다(자동 연결은 하지 않는다). ' +
  '연결 뒤 `controllerIdentity`(pd 110 serial·114 ID·109 이름·101 모델)를 돌려주고, `expectSerial` 과 다르거나 serial 을 읽지 못하면 바로 연결을 끊고 `IDENTITY_MISMATCH` 로 돌려준다. ' +
  '같은 제어기를 **다른 창이 이미 쥐고 있으면 뺏지 않고** `CONSOLE_HELD_BY_OTHER_WINDOW`(그 창 id·workspace)와 선택지를 돌려준다(명령 콘솔은 단일 클라이언트). ' +
  '이미 그 제어기에 연결된 창이면 다시 연결하지 않고 정체만 읽는다(`alreadyConnected:true`). 연결만 하는 도구라 모션 게이트·사용자 확인이 없다. ' +
  '창이 여럿이면 extensionInstanceId > 이 세션이 고정한 창(extension_resolve) > 세션 대상 폴더의 창 > 연결된 창/리더 순으로 고른다.',
  {
    host: z.string().optional().describe('연결할 제어기 IPv4. 생략하면 창의 마지막 대상'),
    port: z.number().int().min(1).max(65535).optional().describe('명령 콘솔 포트(기본 창의 현재 값, 보통 1402)'),
    expectSerial: z.union([z.string(), z.array(z.string())]).optional().describe('기대하는 제어기 serial(pd 110, 예: 0014FF-02300289). 다르면 연결을 끊고 IDENTITY_MISMATCH'),
    extensionInstanceId: z.string().optional().describe('연결할 VS Code 창(extension_list 로 확인). 생략하면 위 순서로 선택'),
  },
  async ({ host, port, expectSerial, extensionInstanceId }) => {
    await currentBridge({ force: true });
    const all = listExtensionInstances(undefined, {});
    if (all.length === 0) {
      return textResult({
        ok: false, error: 'EXTENSION_NOT_FOUND', sent: false,
        detail: '살아 있는 확장 창이 없다 — VS Code 에서 GPL 확장이 실행 중이어야 연결할 수 있다.',
        recovery: { action: 'ASK_USER', retryCurrentCommand: false, detail: 'extension_status {wake:true} 로 확장을 깨워 본 뒤에도 없으면 사용자에게 VS Code 실행을 요청할 것.' },
        transport: transportInfo(),
      });
    }
    // ── 창 고르기 ──
    let win;
    let via;
    if (extensionInstanceId) {
      const r = resolveExtensionInstance(undefined, { instanceId: extensionInstanceId });
      if (!r.ok) return textResult({ ...r, sent: false, recovery: { action: 'RESOLVE_EXTENSION', retryCurrentCommand: false, detail: 'extension_list 로 살아 있는 창의 id 를 확인할 것.' } });
      win = r.instance;
      via = 'explicit-instance';
    } else {
      const pinned = pinnedInstanceId ? all.find((p) => p.extensionInstanceId === pinnedInstanceId) : null;
      const sess = pinned ? null : pickSessionWindow(all, sessionTarget?.dir ?? process.cwd());
      const chosen = pinned ? { instance: pinned, via: 'pinned' } : (sess ?? pickConsoleRouteInstance(all));
      win = chosen.instance;
      via = chosen.via;
    }
    const wantHost = typeof host === 'string' && host.trim() ? host.trim() : null;
    const targetIp = wantHost ?? (win.ip ?? currentHost());
    const targetPort = port ?? (Number.isInteger(win.port) ? win.port : currentPort());
    const sameTarget = String(win.ip ?? '').trim().toLowerCase() === targetIp.toLowerCase() && (!Number.isInteger(win.port) || win.port === targetPort);
    const alreadyConnected = win.connected === true && sameTarget;
    const windowInfo = { extensionInstanceId: win.extensionInstanceId, workspace: win.workspace ?? null, via };

    if (!alreadyConnected) {
      // 이 창이 다른 제어기에 연결돼 디버그 세션을 쥐고 있으면 연결을 바꾸지 않는다 — 세션이 끊긴다.
      if (win.connected === true && win.debugSessionActive === true) {
        return textResult({
          ok: false, error: 'DEBUG_SESSION_ACTIVE', sent: false, window: windowInfo,
          detail: `창이 ${win.ip}:${win.port ?? '?'} 에 연결돼 디버그 세션을 쥐고 있다 — ${targetIp}:${targetPort} 로 바꾸면 세션이 끊긴다.`,
          recovery: { action: 'ASK_USER', retryCurrentCommand: false, detail: '사용자 동의를 받은 뒤 디버그 세션을 끝내거나, extensionInstanceId 로 다른 창을 지정할 것.' },
        });
      }
      // 같은 제어기를 다른 창이 쥐고 있으면 뺏지 않는다.
      const holder = findConsoleHolder(all, { excludeId: win.extensionInstanceId, ip: targetIp, port: targetPort });
      if (holder) {
        logLine(`  connect 전송 안 함 | CONSOLE_HELD_BY_OTHER_WINDOW (대상 창 ${win.extensionInstanceId}, 점유 창 ${holder.extensionInstanceId})`);
        return textResult({ ...consoleHeldResult({ window: win, holder, ip: targetIp, port: targetPort, action: 'connect' }), transport: transportInfo() });
      }
      let res;
      try {
        res = await callExtension('gpl.ai.debug.connect', { silent: true, ...(wantHost ? { ip: wantHost } : {}), ...(port ? { port } : {}) },
          { timeoutMs: 30_000, instanceId: win.extensionInstanceId });
      } catch (err) {
        return textResult({ ok: false, error: 'bridge-unavailable', detail: err?.message ?? String(err), sent: false, window: windowInfo, hint: 'extension_status 로 확장 브리지를 확인할 것.' });
      }
      const r = res?.ok ? res.result : null;
      if (!r?.ok) {
        const detail = String(r?.error ?? res?.detail ?? res?.error ?? 'unknown');
        logLine(`  connect 실패 ${targetIp}:${targetPort} — ${detail}`);
        return textResult({
          ok: false, error: 'CONNECT_FAILED', connected: false, window: windowInfo, controller: { ip: r?.ip ?? targetIp, port: r?.port ?? targetPort },
          detail,
          hint: /ECONNREFUSED|probe-failed|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/.test(detail)
            ? '명령 콘솔이 응답하지 않았다 — 열려 있는 VS Code 창 외에 GDE·다른 PC 가 단일 클라이언트 연결을 쥐고 있거나 주소가 틀렸을 수 있다(원인 미확정). 제어기 다운으로 결론내지 말고 controller_status 로 관측할 것.'
            : undefined,
          transport: transportInfo(),
        });
      }
      // presence 가 연결 상태를 반영할 때까지 잠깐 기다린다 — 이후 도구의 경로 선택이 이 창을 보게.
      for (let i = 0; i < 20; i++) {
        if (listExtensionInstances(undefined, {}).find((p) => p.extensionInstanceId === win.extensionInstanceId)?.connected === true) break;
        await sleep(150);
      }
      bridgeState.checkedAt = 0;
      controllerAddress({ force: true });
    }

    const identity = await readIdentityViaWindow(win.extensionInstanceId);
    const mismatch = expectSerial !== undefined ? evaluateIdentity(identity, expectSerial) : null;
    if (mismatch) {
      let disconnected = false;
      try {
        const d = await callExtension('gpl.ai.debug.disconnect', {}, { timeoutMs: 15_000, instanceId: win.extensionInstanceId });
        disconnected = d?.ok === true;
      } catch { /* 끊기 실패는 아래 응답에 알린다 */ }
      logLine(`  connect ${targetIp}:${targetPort} — IDENTITY_MISMATCH (${mismatch.reason}), 연결 ${disconnected ? '해제' : '해제 실패'}`);
      return textResult({
        ok: false, error: 'IDENTITY_MISMATCH', connected: !disconnected, disconnected, window: windowInfo,
        controller: { ip: targetIp, port: targetPort },
        controllerIdentity: identity, identityMismatch: mismatch,
        detail: `${mismatch.message} ${disconnected ? '연결을 끊었다.' : '연결을 끊지 못했다 — extension_command gpl.ai.debug.disconnect 로 끊을 것.'}`,
        recovery: { action: 'ASK_USER', retryCurrentCommand: false, detail: '다른 장비에 붙었을 수 있다 — host/expectSerial 을 확인하고 사용자에게 어느 장비인지 물을 것.' },
        transport: transportInfo(),
      });
    }
    const envMismatch = expectSerial === undefined ? evaluateIdentity(identity, process.env.GPL_EXPECTED_SERIAL) : null;
    logLine(`  connect ${targetIp}:${targetPort} — ${alreadyConnected ? '이미 연결' : '연결'}, serial ${identity?.serial ?? '?'}`);
    return textResult({
      ok: true, connected: true, alreadyConnected, window: windowInfo,
      controller: { ip: targetIp, port: targetPort },
      controllerIdentity: identity,
      ...(identity === null ? { identityNote: '연결은 됐지만 pd 110·114·109·101 을 읽지 못했다 — 장비를 확인하지 못했다. expectSerial 을 줬다면 IDENTITY_MISMATCH 로 끊었을 것이다.' } : {}),
      ...(envMismatch ? { identityMismatch: envMismatch } : {}),
      ...(CONFIGURED_HOST && CONFIGURED_HOST.toLowerCase() !== targetIp.toLowerCase()
        ? { note: `이 MCP 의 GPL_HOST(${CONFIGURED_HOST})와 다른 장비(${targetIp})다 — 이후 도구는 연결된 창의 주소를 따른다.` } : {}),
      transport: transportInfo(),
    });
  });

tool('extension_command',
  'VS Code GPL 확장의 명령(gpl.*)을 실행하고 결과를 받는다 — 제어기 콘솔 명령이 아니라 **확장 기능 자체**를 쓰는 도구다. ' +
  '자주 쓰는 것: gpl.deploy(/GPL 업로드+Compile, Start 없음) · gpl.quickCompile(변경분만) · gpl.start(실행) · ' +
  'gpl.controller.pushBreakpoints/pullBreakpoints · gpl.ai.debug.getState/getConnectionState/setBreakpoint/evaluate/loop · ' +
  'gpl.diagnosticSnapshot · gpl.controller.showDashboard · gpl.controller.threadBreak({threadName}) 등. ' +
  '인자 형식은 확장 런북(Command ID 표)을 따른다. 제어기 안전 조건(Step 연타·정지 정착·Compile→Start 완충)은 확장의 명령 정책이 ' +
  '자동으로 지키며, 보류되면 result.error="policy-hold"로 돌아온다(제어기에 보내지 않은 상태). ' +
  `**사람 전용 명령은 실행할 수 없다**(error="AI_BLOCKED", 전송 안 됨): ${AI_BLOCKED_COMMANDS.map((c) => c.command).join(' · ')} — ` +
  '되돌릴 수 없는 명령이라 사용자가 UI 에서 직접 실행한다. 우회 경로를 찾지 말고 사용자에게 요청할 것.',
  {
    command: z.string().describe('확장 명령 ID (gpl.* 형식)'),
    args: z.any().optional().describe('명령 인자(객체/문자열). 생략하면 인자 없이 호출'),
    timeoutMs: z.number().int().min(1000).max(600000).optional().describe('응답 대기(ms, 기본 30000). Deploy처럼 오래 걸리는 명령은 크게'),
    extensionInstanceId: z.string().optional().describe('명령을 실행할 VS Code 창(extension_list/extension_resolve 로 확인). 생략하면 현재 경로'),
  },
  async ({ command, args, timeoutMs, extensionInstanceId }) => {
    if (!BRIDGE_COMMAND_ID_PATTERN.test(command)) {
      return textResult({ ok: false, error: 'unsupported-command', hint: `'${command}' — 이 확장의 명령(gpl.*)만 실행할 수 있다.` });
    }
    // AI 차단 목록(aiPolicy.js) — 확장 쪽에서도 브리지/URI/명령 자체가 막지만, 왕복 없이 사유를 바로 돌려준다.
    const blocked = aiBlockedResult(command);
    if (blocked) {
      logLine(`  block ${command} — AI 차단 명령(사람 전용)`);
      return textResult(blocked);
    }
    const res = await callExtension(command, args, { timeoutMs, instanceId: extensionInstanceId });
    return textResult({ command, ...res, transport: transportInfo() });
  });

// ── 런타임 콘솔 스트림 읽기 (2026-10-14 §1-EP) ────────────────────────────────
// 확장이 받는 런타임 콘솔(1403) 줄을 커서 기준으로 읽는다. 서버(확장)가 `untilPattern`/`waitMs` 동안 대신 기다리므로
// AI 가 "언제 읽을지" 를 정하려고 폴링하지 않아도 된다. 같은 줄은 확장이 파일(`captureFile`)에도 남기므로 사용자는 그 파일을
// 통째로 열어 볼 수 있다 — 단, 상태 판단의 근거는 이 도구의 응답(라이브 스트림의 사본)이지 그 파일이 아니다(§0 하드 규칙 1 의 취지).
tool('runtime_console_read',
  '런타임 콘솔(1403) 출력을 **한 번에** 읽는다 — `cursor` 이후의 새 줄을 돌려주고 `nextCursor` 를 준다(다음 호출에 그대로 넘길 것). ' +
  '`untilPattern`(정규식)을 주면 그 줄이 올 때까지(최대 waitMs) 확장이 기다렸다가 누적 줄을 한 번에 돌려준다 — ' +
  '"프로그램이 X 를 출력할 때까지" 를 반복 조회로 확인하지 말고 이것 하나로 끝낼 것. 패턴 없이 waitMs 만 주면 새 줄이 하나라도 올 때까지 기다린다. ' +
  '응답: {ok, lines:[{seq,at,text,project?}], nextCursor, dropped(링버퍼에서 밀려 못 본 줄 수), matched, timedOut, status(콘솔 연결 상태), captureFile}. ' +
  '링버퍼는 최근 2000줄(확장 재시작 시 비워짐)이다 — **지난 실행(에이징 등) 이력은 `runtime_console_search`** 로 캡처 파일에서 찾을 것. ' +
  '제어기에 명령을 보내지 않는다(확장의 수신 버퍼만 읽는다). 확장 브리지가 필요하다.',
  {
    cursor: z.number().int().min(0).optional().describe('이 seq 부터 읽는다(이전 응답의 nextCursor). 생략하면 — waitMs 0 이면 버퍼의 최근 maxLines 줄, waitMs 를 주면 지금부터 오는 줄'),
    maxLines: z.number().int().min(1).max(2000).optional().describe('최대 줄 수(기본 200)'),
    waitMs: z.number().int().min(0).max(120000).optional().describe('새 줄/패턴을 기다릴 시간(ms, 기본 0 = 지금 있는 것만)'),
    untilPattern: z.string().optional().describe('이 정규식(대소문자 무시)에 맞는 줄이 올 때까지 기다린다. 맞으면 matched:true'),
    extensionInstanceId: z.string().optional().describe('읽을 VS Code 창(생략하면 현재 경로 = 제어기에 연결된 창)'),
  },
  async ({ cursor, maxLines, waitMs, untilPattern, extensionInstanceId }) => {
    const wait = waitMs ?? 0;
    // 창을 지정하지 않았고 세션 대상(project_target)이 있으면 그 대상의 창(workspace-match)으로 보낸다 — deploy/controller_status 와 같은 기준(11-11).
    const route = sessionConsoleRoute(extensionInstanceId);
    let res;
    try {
      res = await callExtension(
        'gpl.ai.debug.runtimeConsoleRead',
        { cursor, maxLines, waitMs: wait, untilPattern },
        { timeoutMs: wait + 20_000, instanceId: route.instanceId },
      );
    } catch (err) {
      return textResult({ ok: false, error: 'bridge-unavailable', detail: err?.message ?? String(err), hint: 'extension_status 로 확장 브리지를 확인할 것. 런타임 콘솔은 확장이 수신한다.' });
    }
    if (!res?.ok) {
      return textResult({ ok: false, error: res?.error ?? 'bridge-failed', detail: res?.detail ?? null, transport: transportInfo() });
    }
    // 실제로 읽은 창이 세션 대상의 창이 아니면 경고 — "출력 없음 = 제어기 무출력" 오판과 헛기다림을 막는다.
    const readId = route.instanceId ?? bridgeState.presence?.extensionInstanceId ?? null;
    const readInstance = route.instances.find((p) => p.extensionInstanceId === readId) ?? null;
    const routeMismatch = routeMismatchOf({ sessionTarget, readInstance });
    return textResult({
      ...(res.result ?? {}),
      routedBy: route.routedBy,
      ...(routeMismatch ? { routeMismatch } : {}),
      transport: transportInfo(),
    });
  });

/**
 * 런타임 콘솔 도구가 읽을 창 — 명시 id > 세션 대상 폴더의 창 > (없음: 종전 경로 = 제어기에 연결된 창).
 * @returns {{instances:Array<object>, instanceId:string|undefined, host:string|null, routedBy:'explicit'|'session-target'|'console-route'}}
 */
function sessionConsoleRoute(explicitId) {
  const instances = listExtensionInstances(undefined, {});
  if (explicitId) return { instances, instanceId: explicitId, host: instances.find((p) => p.extensionInstanceId === explicitId)?.ip ?? null, routedBy: 'explicit' };
  const win = sessionTarget?.dir ? pickSessionWindow(instances, sessionTarget.dir) : null;
  if (win) return { instances, instanceId: win.instance.extensionInstanceId, host: win.instance.ip ?? null, routedBy: 'session-target' };
  return { instances, instanceId: undefined, host: null, routedBy: 'console-route' };
}

// ── 런타임 콘솔 이력 검색 (2026-10-22 Sample Prep 요청) ──────────────────────────
// 링버퍼 밖의 지난 출력은 확장이 남기는 캡처 파일에만 있다. 사용자·AI 모두 그 파일이 있는 줄 몰라 Bash 로 %TEMP% 를 뒤졌다.
// 같은 PC 의 파일을 이 서버가 직접 읽는다(확장 브리지·제어기 불필요). 경로 규칙과 형식은 consoleCapture.js.
tool('runtime_console_search',
  '런타임 콘솔(1403) **지난 출력 이력**을 확장의 캡처 파일에서 찾는다(제어기·확장 브리지 불필요, 읽기 전용). ' +
  '"이 제어기에서 전에 에이징을 어떻게 돌렸나"처럼 링버퍼(runtime_console_read, 최근 2000줄) 밖의 기록을 볼 때 쓴다. ' +
  `파일: %TEMP%\\gpl-controller\\runtime-console-<GPL_HOST>.log(+ 직전 .1.log, 각 2 MB 에서 교체 — 그보다 오래된 기록은 없다). ` +
  '줄은 PC 수신 시각(UTC)·프로젝트·텍스트이고, `--- capture start / reconnected … not listening for N s / capture paused ---` 마커가 확장이 듣지 않은 구간을 알려 준다(마커가 없는 공백 = 출력이 없었음). ' +
  '같은 IP 로 실물 제어기를 바꿔 끼우면 기록이 한 파일에 섞인다 — project 와 시각으로 가를 것. ' +
  '응답: {ok, files:[{path,exists,bytes}], scannedLines, matchedLines, totalHits, returnedLines, truncated, truncatedBy?:"count"|"chars", omittedOldest?, latestFirst, lines:[{at,project?,text,marker,file,line}]}. ' +
  '**개수 상한(maxResults, 기본 200)과 출력 크기 상한(maxChars, 기본 30000자)을 넘으면 가장 오래된 것부터 버려** 최근 것을 남긴다 — 흔한 문구 하나로 결과가 도구 한도를 넘어 파일로 잘려 가던 사건(2026-11-05) 때문이다. ' +
  'totalHits(필터에 걸린 전체)와 returnedLines 를 비교하면 얼마나 잘렸는지 알 수 있고, 더 보려면 since/until 로 구간을 나눌 것. latestFirst:true 면 최신 줄이 맨 앞이다.',
  {
    pattern: z.string().optional().describe('정규식(대소문자 무시). 예: "Repeat (start|end)|Cycle end|ERROR". 생략하면 모든 줄'),
    since: z.string().optional().describe('이 시각 이후(ISO 8601, 예: 2026-10-20T22:00:00+09:00)'),
    until: z.string().optional().describe('이 시각 이전(ISO 8601)'),
    project: z.string().optional().describe('이 프로젝트의 줄만(대소문자 무시). 마커는 항상 포함'),
    maxResults: z.number().int().min(1).max(2000).optional().describe('돌려줄 최대 줄 수(기본 200). 넘으면 가장 오래된 것부터 버린다'),
    maxLines: z.number().int().min(1).max(2000).optional().describe('maxResults 의 옛 이름 — 둘 다 주면 maxResults 가 이긴다'),
    latestFirst: z.boolean().optional().describe('true 면 최신 줄이 맨 앞(내림차순). 기본 false = 시각 오름차순'),
    maxChars: z.number().int().min(1000).max(200000).optional().describe('응답 줄 목록의 대략 최대 문자 수(기본 30000) — 도구 결과 한도 초과를 막는다'),
    includeMarkers: z.boolean().optional().describe('듣기 상태 마커 포함(기본 true)'),
  },
  async ({ pattern, since, until, project, maxResults, maxLines, latestFirst, maxChars, includeMarkers }) => {
    // 캡처 파일은 제어기 IP 별이다 — 세션 대상의 창이 보는 제어기 파일을 읽는다(runtime_console_read 와 같은 기준, 11-11).
    const route = sessionConsoleRoute(undefined);
    const host = route.host ?? currentHost();
    const result = searchCapture({ files: captureFilesFor(host), pattern, since, until, project, maxResults: maxResults ?? maxLines ?? 200, latestFirst, maxChars, includeMarkers: includeMarkers ?? true });
    return textResult({ host, routedBy: route.routedBy, ...result });
  });

// ── 제어기 시계 (2026-10-24 SamplePrep 요청) ─────────────────────────────────
// `date` 단독 = 시각 조회, `date mm-dd-yyyy hh:mm:ss` = 설정(실기 STATUS 0). 제어기에는 시간대가 없어 PC 로컬 시각을 그대로 보낸다.
// 동기화는 확장 브리지가 있으면 확장 명령 gpl.controller.syncClock 으로 보낸다 — 왕복 보정을 확장의 명령 콘솔 큐 안에서
// 재야 브리지 파일 왕복 지연이 섞이지 않는다. 브리지가 없을 때만 이 서버가 같은 절차(clock.js)를 직접 접속으로 돈다.
const CLOCK_COMMAND_TIMEOUT_MS = 5000;

function clockIo() {
  return {
    send: (command) => sendGuarded(command, { timeoutMs: Math.min(TIMEOUT, CLOCK_COMMAND_TIMEOUT_MS) }),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))),
  };
}

/** controller_status.clock — date 1회. 브리지 경유면 왕복에 브리지 지연이 섞여 uncertaintySec 가 커진다. */
async function probeClock() {
  try {
    return clockStatusField(await readControllerClock(clockIo()));
  } catch (err) {
    return { ok: false, error: 'probe-failed', detail: err?.message ?? String(err) };
  }
}

tool('sync_controller_clock',
  '제어기 시계를 PC 로컬 시각에 맞춘다(명령 콘솔 `date`). **두 단계로 쓴다:** ① `confirm` 없이 호출 → dry run: 현재 오프셋(before.offsetSec = 제어기 − PC)과 ' +
  '보낼 명령(wouldSend)만 돌려주고 아무것도 바꾸지 않는다. ② 사용자 동의를 받은 뒤 `confirm:true` → 다음 정각 초에 도착하도록 왕복/2 만큼 앞당겨 ' +
  '`date mm-dd-yyyy hh:mm:ss` 를 보내고(sent), 다시 읽어 남은 오차(residualSec)를 보고한다. ' +
  '제어기 상태(시계)를 바꾸지만 **모션은 일으키지 않는다**. 제어기에는 시간대가 없어 PC 로컬 시각을 그대로 보낸다(pcTimeZone 은 표시용). ' +
  '제어기 표시가 초 단위라 오프셋 추정에는 ±0.5 s 이상의 오차가 있다(uncertaintySec). 재부팅 뒤 시각이 유지되는지는 미확인. ' +
  '확장 브리지가 있으면 확장 명령 gpl.controller.syncClock 으로 실행한다(via:"extension"). 단순 조회는 controller_status 의 clock 필드로 충분하다.',
  {
    confirm: z.boolean().optional().describe('true 일 때만 실제로 시계를 설정한다 — 사용자 동의를 받은 뒤에만 넣을 것. 생략하면 dry run'),
    extensionInstanceId: z.string().optional().describe('실행할 VS Code 창(생략하면 현재 경로)'),
  },
  async ({ confirm, extensionInstanceId }) => {
    const dryRun = confirm !== true;
    const b = await currentBridge();
    if (b.available) {
      let res;
      try {
        res = await callExtension('gpl.controller.syncClock', { dryRun }, { timeoutMs: 30_000, instanceId: extensionInstanceId });
      } catch (err) {
        return textResult({ ok: false, error: 'bridge-unavailable', detail: err?.message ?? String(err), outcome: SEND_OUTCOME_NOT_SENT, transport: transportInfo() });
      }
      if (res?.ok && res.result && typeof res.result === 'object') {
        const summary = summarizeClockSync(res.result);
        logLine(`  clock ${dryRun ? 'preview' : 'sync'} via extension — ${JSON.stringify({ before: summary.before?.offsetSec, residual: summary.residualSec ?? null, ok: summary.ok })}`);
        return textResult({ ...summary, via: 'extension', transport: transportInfo() });
      }
      // 확장 창이 명령 콘솔을 쥐고 있으므로 직접 접속으로 우회하지 않는다. 설정 요청이 집어 간 뒤 타임아웃이면 결과 미확정.
      const unknown = !dryRun && res?.error === 'bridge-timeout' && res.sent !== false;
      return textResult({
        ok: false,
        error: res?.error ?? 'bridge-failed',
        detail: res?.detail ?? null,
        outcome: unknown ? SEND_OUTCOME_UNKNOWN : SEND_OUTCOME_NOT_SENT,
        hint: unknown
          ? '확장이 동기화를 실행 중일 수 있다 — 같은 요청을 곧바로 다시 보내지 말고 controller_status 의 clock 으로 오프셋을 관측할 것.'
          : '확장이 gpl.controller.syncClock 을 모르면(구버전) 확장을 갱신할 것. 확장 창이 명령 콘솔을 맡고 있어 직접 접속으로 우회하지 않는다.',
        transport: transportInfo(),
      });
    }
    if (BRIDGE_MODE === 'only') {
      return textResult({ ok: false, error: 'bridge-unavailable', detail: `GPL_BRIDGE=only — 확장 브리지를 쓸 수 없다(${b.reason}). ${bridgeHint(b)}`, outcome: SEND_OUTCOME_NOT_SENT, transport: transportInfo() });
    }
    const result = summarizeClockSync(await syncControllerClock(clockIo(), { dryRun }));
    logLine(`  clock ${dryRun ? 'preview' : 'sync'} direct — ${JSON.stringify({ before: result.before?.offsetSec, residual: result.residualSec ?? null, ok: result.ok })}`);
    return textResult({ ...result, via: 'direct-tcp', transport: transportInfo() });
  });

/**
 * 확장 창의 디버그 세션 여부로 파괴적 도구를 거부한다(debugSessionGuard.js — 형식은 unload-after-group-compile 과 같다).
 * presence 의 `debugSessionActive` 가 정본이고, 브리지가 없으면(직접 접속) 알 수 없어 통과한다.
 */
async function guardDebugSession(tool, { confirmDebugSession, action } = {}) {
  const b = await currentBridge().catch(() => null);
  const refusal = debugSessionRefusal({ tool, debugSessionActive: b?.presence?.debugSessionActive, confirmDebugSession, action });
  if (refusal) logLine(`  ${tool} | 전송 안 함 | ${refusal.refused}`);
  return refusal ? textResult({ ...refusal, transport: transportInfo() }) : null;
}

// ── 제어기 /GPL 폴더 목록 (2026-10-14 §1-EP, 개선 요청 §8) ─────────────────────────
// Unload 뒤에도 Free 메모리가 모자라 Start 가 -200 이던 사건의 진짜 원인은 /GPL 에 남아 있던 다른 프로젝트였다.
// 콘솔에는 로드/잔존 프로젝트를 보는 명령이 없으므로(`Show Project` 는 -714) 확장 FTP 로 폴더 목록을 읽는다.
tool('list_remote_projects',
  '제어기 `/GPL`(기본) 아래 프로젝트 폴더 목록 — 이름·파일 수·바이트·최근 수정 시각과, 확장이 아는 **마지막 업로드 출처(로컬 폴더)**. ' +
  '"Unload 했는데 메모리가 안 풀린다 / Start 가 -200" 이면 먼저 이걸로 **다른 프로젝트가 /GPL 에 남아 있는지** 볼 것(개선 요청 §8). ' +
  '읽기 전용(FTP LIST) — 정리는 사용자 동의를 받은 뒤 `clear_remote_folder` 로 한다(/GPL 만). 확장 브리지가 필요하다. ' +
  '제어기 경로는 대소문자를 구분한다(2026-11-13 실측: /flash/data/LABWARE ≠ labware).',
  {
    root: z.string().optional().describe('조회할 원격 루트(기본 /GPL). /flash/projects 도 가능'),
    extensionInstanceId: z.string().optional().describe('FTP 를 열 VS Code 창(생략하면 현재 경로)'),
  },
  async ({ root, extensionInstanceId }) => {
    let res;
    try {
      res = await callExtension('gpl.ai.debug.listRemoteProjects', { root }, { timeoutMs: 40_000, instanceId: extensionInstanceId });
    } catch (err) {
      return textResult({ ok: false, error: 'bridge-unavailable', detail: err?.message ?? String(err), hint: 'extension_status 로 확장 브리지를 확인할 것. FTP 는 확장만 연다.' });
    }
    if (!res?.ok) {
      return textResult({ ok: false, error: res?.error ?? 'bridge-failed', detail: res?.detail ?? null, transport: transportInfo() });
    }
    return textResult({ ...(res.result ?? {}), transport: transportInfo() });
  });

// ── 제어기 /GPL 비우기 (2026-10-21 사용자 결정) ─────────────────────────────
// 종전에는 "삭제는 사용자가 트리의 「/GPL 비우기」로" 였다. 이제 AI 가 사용자 동의를 받고 confirm:true 로 실행한다.
// 확장 쪽(gpl.ai.debug.clearRemoteFolder)이 모달 없이 처리하고, 범위(/GPL 만)·flash 차단·배포 잠금·쓰레드 게이트를 강제한다.
tool('clear_remote_folder',
  '제어기 `/GPL`(로드 폴더)의 항목을 지운다(폴더 자체는 남는다). **두 단계로 쓴다:** ① `confirm` 없이 호출 → 지울 목록만 돌려준다(`dryRun:true`, 아무것도 지우지 않음). ' +
  '② 그 목록을 사용자에게 보여 주고 **동의를 받은 뒤에만** `confirm:true` 와 동의받은 `names` 로 다시 호출 → 그 항목만 지운다. ' +
  '`names` 를 생략하면 그 시점의 전부를 지운다(미리보기 뒤 생긴 항목까지) — 동의받은 목록을 넘기는 것을 권장. ' +
  '`/flash/...` 는 되돌릴 수 없어 `AI_BLOCKED`(사용자에게 트리의 Flash 「폴더 비우기」를 요청), 그 밖의 경로는 `root-not-allowed`. ' +
  '배포 중이면 `deploy-busy`, 정착하지 않은(Running·Paused 등) 쓰레드가 있으면 `threads-running`(응답에 전체 쓰레드 목록·상태와 `recommendedAction` — 정지도 동의를 받아 `stop_threads` 로 한 뒤 재호출. Idle/Stopped 쓰레드는 막지 않는다 — `stop_threads` 와 같은 판정이고, 남은 것은 비운 뒤 `unload_project` 로 걷어 낸다), Show Thread 무응답이면 `thread-state-unknown` — 모두 지우지 않은 상태다. ' +
  '확장에 디버그 세션이 열려 있으면(`transport.extension.debugSessionActive`) 지우지 않고 `refused:"debug-session-active"` — 사용자 동의 뒤 `confirmDebugSession:true`. ' +
  '응답: {ok, root, targets, deleted, failed:[{name,error}], missing(지정했지만 없던 이름), next}. 확장 브리지가 필요하다.',
  {
    names: z.array(z.string()).optional().describe('지울 항목 이름(/GPL 바로 아래 폴더·파일, 대소문자 무시). 생략하면 전부'),
    confirm: z.boolean().optional().describe('true 일 때만 실제로 지운다 — 사용자 동의를 받은 뒤에만 넣을 것'),
    confirmDebugSession: z.boolean().optional().describe('디버그 세션이 열려 있다는 거부(refused:"debug-session-active")를 받고 사용자 동의를 받았을 때만 true'),
    root: z.string().optional().describe('비울 원격 폴더(기본 = 설정된 로드 폴더 /GPL). 그 밖의 경로는 거절된다'),
    extensionInstanceId: z.string().optional().describe('FTP 를 열 VS Code 창(생략하면 현재 경로)'),
  },
  async ({ names, confirm, confirmDebugSession, root, extensionInstanceId }) => {
    // 목록 미리보기는 읽기 전용이라 통과 — 실제로 지우려는 호출(confirm:true)만 디버그 세션을 본다.
    if (confirm === true) {
      const refused = await guardDebugSession('clear_remote_folder', { confirmDebugSession });
      if (refused) return refused;
    }
    let res;
    try {
      res = await callExtension('gpl.ai.debug.clearRemoteFolder', { names, confirm, root }, { timeoutMs: 120_000, instanceId: extensionInstanceId });
    } catch (err) {
      return textResult({ ok: false, error: 'bridge-unavailable', detail: err?.message ?? String(err), hint: 'extension_status 로 확장 브리지를 확인할 것. FTP 는 확장만 연다.' });
    }
    if (!res?.ok) {
      return textResult({ ok: false, error: res?.error ?? 'bridge-failed', detail: res?.detail ?? null, transport: transportInfo() });
    }
    logLine(`  ${confirm ? 'clear' : 'preview'} ${res.result?.root ?? root ?? '/GPL'} — ${JSON.stringify(res.result?.deleted ?? res.result?.targets ?? [])}`);
    // 쓰레드 상태를 확인하지 못해 지우지 않은 경우 — 다음 단계를 사용자 호출이 아니라 도구로 가리킨다(12-09).
    const unconfirmed = res.result?.ok === false && ['not-connected', 'thread-state-unknown'].includes(res.result.error);
    return textResult({
      ...(res.result ?? {}),
      ...(unconfirmed ? { sent: false, recommendedAction: 'show_threads 로 쓰레드 상태를 관측하고(같은 상태에서 되면 일시적 무응답), 창이 연결돼 있지 않으면 connect_controller 로 연결한 뒤 clear_remote_folder 를 다시 호출할 것 — 인자 없는 gpl.controller.connect 는 사람용 입력 상자를 띄운다.' } : {}),
      transport: transportInfo(),
    });
  });

// ── 자동화 대상 프로젝트 (2026-08-31 개선안 §15~§27) ──────────────────────
// 확장의 `gpl.deploy`/`gpl.uploadOnly`/`gpl.uploadStart`/`gpl.quickCompile`/`gpl.start` 는 인자로 대상을 받으면
// **UI 를 띄우지 않고** 구조화된 결과를 돌려준다(그 전에는 QuickPick 이 열려 자동화가 멈췄다). 여기서는 그 인자를
// 항상 채워 보내고, 대상을 세션에 고정해 배포·컴파일·실행·Unload 가 전부 같은 프로젝트로 나가게 한다.
// (`gpl.saveToFlash` 도 같은 인자 규약이었으나 2026-09-07 부터 AI 경로에서 차단된다 — aiPolicy.js.)

/** 확장 `gpl.automation.target` 성공 응답 축약 — 후보 목록은 개수만 남긴다(실패 응답의 candidates 는 그대로 올라간다). */
function compactTargetResponse(extension) {
  if (!extension || typeof extension !== 'object' || !Array.isArray(extension.candidates)) return extension;
  const { candidates, ...rest } = extension;
  return { ...rest, candidateCount: candidates.length };
}

/** 브리지 실패 응답에 싣는 창 목록 — "어느 창이 요청을 집어 가야 했는지" 를 추측하지 않게. */
function describeInstancesForError() {
  return listExtensionInstances(currentHost(), {}).map((p) => ({
    extensionInstanceId: p.extensionInstanceId ?? null,
    pid: p.pid,
    version: p.extensionVersion ?? null,
    workspace: p.workspace ?? null,
    connected: !!p.connected,
    leader: !!p.leader,
  }));
}

tool('project_target',
  '이 세션의 대상 프로젝트를 조회/고정/해제한다. **작업 시작 시 한 번 고정할 것** — 이후 모든 도구(compile_project·' +
  'start_project·deploy_project·show_thread …)가 인자를 생략해도 같은 대상을 쓴다(unload_project 도 같다 — 생략하면 이 대상, 전부 내리려면 all:true 를 명시). ' +
  '인자 없이 부르면 현재 상태만 돌려준다: 세션 대상·출처(argument/session-target)·워크스페이스 후보 목록' +
  '(각 후보의 runnable = `.gpr` 에 ProjectStart 가 있는 실행 가능 프로젝트인지, 라이브러리면 참조하는 프로젝트명). ' +
  '**"왜 이 프로젝트가 올라갔지"를 추론하지 말고 이 도구로 확인할 것.** ' +
  'clear=true 면 고정을 푼다. 확장 브리지가 켜져 있으면 확장 쪽 세션 대상도 함께 고정된다.',
  {
    project: z.string().optional().describe('프로젝트 이름(.gpr ProjectName 또는 폴더명)'),
    projectDir: z.string().optional().describe('프로젝트 폴더 경로(이름이 겹칠 때 이것으로 특정)'),
    projectFile: z.string().optional().describe('.gpr 또는 프로젝트 안의 소스 파일 경로'),
    clear: z.boolean().optional().describe('true면 세션 대상 고정을 해제'),
  },
  async ({ project, projectDir, projectFile, clear }) => {
    let extension = null;
    let extensionError = null;
    /** 확장이 돌려준 구조화 실패(PROJECT_AMBIGUOUS 등) — 있으면 대상을 고정하지 않는다(§3.2). */
    let resolveFailure = null;
    const b = await currentBridge();
    if (b.available) {
      try {
        const routing = resolveExtensionInstance(currentHost(), { projectDir: projectDir ?? (projectFile ? path.dirname(projectFile) : undefined) ?? sessionTarget?.dir ?? undefined });
        if (!routing.ok) { throw new Error(`대상 VS Code 창을 확정할 수 없음: ${routing.error}`); }
        const res = await callExtension('gpl.automation.target', { project, projectDir, projectFile, clear }, { instanceId: routing.instance.extensionInstanceId });
        if (!res?.ok) {
          extensionError = res?.detail ?? res?.error ?? 'unknown';
        } else if (res.result && typeof res.result === 'object' && res.result.ok === false) {
          // 확장이 대상을 정하지 못했다 — 결과를 그대로 올려 보내고 세션 대상은 건드리지 않는다.
          resolveFailure = res.result;
        } else {
          extension = res.result ?? null;
        }
      } catch (err) {
        extensionError = err?.message ?? String(err);
      }
    }
    if (clear === true) {
      sessionTarget = null;
    } else if (resolveFailure) {
      // 해석 실패 — 고정하지 않는다. 요청 이름을 세션에 박으면 이후 도구가 미확정 대상을 확정된 것처럼 쓴다.
      return textResult({
        ok: false,
        error: resolveFailure.error,
        detail: resolveFailure.detail,
        requestedProject: project ?? projectDir ?? projectFile ?? null,
        effectiveTarget: null,
        candidates: resolveFailure.candidates ?? [],
        target: sessionTarget,
        transport: transportInfo(),
        recovery: {
          action: 'SELECT_PROJECT_DIR',
          retryCurrentCommand: false,
          detail: '후보를 사용자에게 보여 주고 어느 것인지 물은 뒤 projectDir 로 다시 호출할 것. '
            + '대상이 확정되지 않았으므로 deploy/compile 계열을 실행하지 말 것.',
        },
      });
    } else if (extension?.target) {
      // 확장이 해석한 이름·폴더를 쓴다(.gpr ProjectName 이 폴더명과 다를 수 있다 — 제어기 명령 인자는 ProjectName).
      setSessionTarget(extension.target.project, { dir: extension.target.dir, verified: true, via: 'extension' });
    } else if (projectDir || projectFile) {
      return textResult({
        ok: false, error: 'PROJECT_TARGET_UNVERIFIED', sent: false,
        // 브리지가 없는 이유를 사유대로 적는다 — 주소 불일치(§1-ES)를 "확장을 확인하라" 로 뭉개면 엉뚱한 조치로 간다.
        detail: extensionError || (b.hostMismatch
          ? `작업 폴더를 확인할 확장 브리지가 없습니다 — ${hostMismatchFix(b.hostMismatch)}`
          : `작업 폴더를 확인할 확장 브리지가 없습니다(${b.reason}). ${bridgeUnavailableHint(b.reason)} 해결한 뒤 project_target을 다시 호출하세요.`),
        hostMismatch: b.hostMismatch ?? null,
        target: sessionTarget, transport: transportInfo(),
      });
    } else if (project && project.trim()) {
      // 브리지가 없는 직접 접속 경로 — 확인해 줄 확장이 없다. 1402 명령의 인자는 이름이므로 이름만으로 고정하되
      // verified:false 로 남겨 "워크스페이스에서 확인되지 않은 대상"임을 응답에 드러낸다.
      setSessionTarget(project, { verified: false, via: b.available ? 'requested' : 'requested-no-bridge' });
    }
    const info = targetProjectInfo(undefined);
    return textResult({
      ok: true,
      target: sessionTarget,
      effectiveProject: info.project,
      effectiveTarget: sessionTarget,
      source: info.source,
      // 성공 응답에는 target 만 — 후보 전체(워크스페이스의 라이브러리까지 70개, 수천 토큰)는 PROJECT_AMBIGUOUS 때만 실린다(개선 요청 §2).
      extension: compactTargetResponse(extension),
      ...(await identityProbe.fields()),
      extensionError,
      // 브리지 요청이 수거되지 않았으면 어느 창이 살아 있고 어느 창이 제어기를 쥐고 있는지 함께 준다(개선 요청 §1).
      ...(extensionError ? { extensionInstances: describeInstancesForError() } : {}),
      transport: transportInfo(),
      hint: sessionTarget
        ? `이후 도구는 project 인자를 생략하면 '${sessionTarget.project}' 를 씁니다`
          + `${sessionTarget.dir ? ` (폴더 ${sessionTarget.dir})` : ''}`
          + `${sessionTarget.verified ? '' : ' — 워크스페이스에서 확인되지 않은 이름입니다(확장 브리지 없음)'}. `
          + '다른 프로젝트는 그 호출에 project 를 직접 주세요.'
        : '작업 대상 미확정 — 이 도구에 projectDir을 지정하고 성공 응답을 확인한 뒤 프로젝트 도구를 사용할 것.',
    });
  });

/** 확장 배포 계열 명령의 결과 판정 — 구조화 오류(PROJECT_AMBIGUOUS 등)를 그대로 올려 보낸다. */
function deployOutcome(mode, command, res) {
  if (!res?.ok) {
    return {
      ok: false,
      mode,
      command,
      error: res?.error ?? 'bridge-failed',
      detail: res?.detail ?? '확장 명령 호출에 실패했다.',
      hint: '확장이 실행 중인지 extension_status 로 확인할 것. 확장 없이 배포(파일 업로드)는 이 서버로 할 수 없다 — 1402 콘솔은 파일을 올리지 못한다.',
    };
  }
  const r = res.result;
  // 확장이 UI 없이 돌려주는 구조화 실패 — 그대로 전달한다(사용자에게 클릭을 요구하지 않기 위한 설계).
  // 확장이 recovery 를 실어 주면 그대로 올라간다(확장 automationRecovery.ts 가 정본).
  if (r && typeof r === 'object' && r.ok === false && typeof r.error === 'string') {
    return { ok: false, mode, command, ...r, ms: res.ms };
  }
  // 배포는 끝까지 갔지만 중간 단계에서 멈춘 경우 — DeployResult 는 `ok` 필드가 없고 success/failedPhase 로 말한다.
  // 그것을 그대로 넘기면 호출자가 "명령은 성공했다"로 오독하므로 여기서 단계별 복구 지시로 번역한다(§16·§17).
  // Compile 이 소켓 리셋으로 끊김(2026-10-22 사고) — 컴파일 에러(DEPLOY_COMPILE: "소스를 고쳐라")와 다른 지시가 필요하다.
  if (r && typeof r === 'object' && r.success === false && r.compileAborted && typeof r.compileAborted === 'object') {
    return {
      ok: false,
      mode,
      command,
      error: 'COMPILE_ABORTED',
      detail: r.failedStatusMessage ?? r.compileAborted.hint,
      failedPhase: r.failedPhase ?? 'COMPILE',
      operationId: r.operationId ?? null,
      compileAborted: r.compileAborted,
      controllerHealth: r.controllerHealth ?? null,
      sentCommand: r.compileAborted.command,
      hint: r.compileAborted.hint,
      recovery: {
        action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: false,
        detail: r.controllerHealth?.state === 'responsive'
          ? '명령 콘솔은 다시 응답했다. 같은 Compile 을 곧바로 되풀이하지 말고 show_threads·controller_status 로 상태를 본 뒤 사용자와 다음 단계를 정할 것.'
          : '명령 콘솔이 응답하지 않는다(controllerHealth). Compile 을 다시 보내지 말고 controller_status 로 관측한 뒤 사용자에게 제어기 상태를 확인할 것.',
      },
      result: r,
      ms: res.ms,
    };
  }
  // FTP 쓰기 전 제어기 정체 확인 실패 — 확장이 구조화 거부(CONTROLLER_UNVERIFIED)로 바꿔 보내지만, 작업 기록에서 복구한 결과 등 원형이 올 때도 같게.
  if (r && typeof r === 'object' && r.success === false && r.failedPhase === 'CONTROLLER_CHECK') {
    return {
      ok: false,
      mode,
      command,
      error: 'CONTROLLER_UNVERIFIED',
      sent: false,
      detail: r.failedStatusMessage ?? '제어기 정체를 확인하지 못해 업로드하지 않았다.',
      reasons: r.controllerCheck?.reasons ?? [],
      controllerCheck: r.controllerCheck ?? null,
      operationId: r.operationId ?? null,
      recovery: deployPhaseRecovery('CONTROLLER_CHECK'),
      ms: res.ms,
    };
  }
  if (r && typeof r === 'object' && r.success === false && typeof r.failedPhase === 'string') {
    return {
      ok: false,
      mode,
      command,
      error: `DEPLOY_${r.failedPhase}`,
      detail: r.failedStatusMessage ?? `배포가 ${r.failedPhase} 단계에서 중단됐다.`,
      failedPhase: r.failedPhase,
      operationId: r.operationId ?? null,
      lockHolder: r.lockHolder ?? null,
      lockHolderIsLocal: r.lockHolderIsLocal ?? null,
      compileErrors: r.compileErrors ?? [],
      provenance: r.provenance ?? null,
      failedStatusCode: r.failedStatusCode ?? null,
      ...(isNotRunnableStartFailure(r.failedPhase, r.failedStatusCode) || isUploadTimeoutFailure(r.failedPhase, r.failedStatusMessage) || isUploadConnectionLostFailure(r.failedPhase, r.failedStatusMessage) ? { retryable: false } : {}),
      ...(r.partialUpload ? { partialUpload: r.partialUpload } : {}),
      recovery: deployPhaseRecovery(r.failedPhase, r.failedStatusCode, r.failedStatusMessage),
      result: r,
      ms: res.ms,
    };
  }
  // Start 뒤 메인 쓰레드가 Error 로 멈춘 경우(§1-EU) — 배포는 성공이지만 프로그램은 돌지 않는다. 호출자가 result 깊숙이
  // 들어가지 않아도 보이게 위로 올리고, "다시 배포" 가 아니라 소스/설정을 볼 일임을 적는다.
  const runtimeError = r && typeof r === 'object' && r.runtimeError && typeof r.runtimeError === 'object' ? r.runtimeError : null;
  return {
    ok: true,
    mode,
    command,
    ...(runtimeError ? {
      runtimeError,
      warning: `Start 뒤 메인 쓰레드 '${runtimeError.threadName}' 가 Error 로 멈췄다(${runtimeError.statusCode ?? '?'} ${runtimeError.statusMessage ?? ''}`
        + `${runtimeError.file ? ` @ ${runtimeError.file}:${runtimeError.line ?? '?'}` : ''}). 업로드·컴파일·Start 는 성공했으므로 다시 배포하지 말고 `
        + `그 위치의 코드와 제어기 설정을 볼 것.${runtimeError.hint ? ` 힌트: ${runtimeError.hint}` : ''}`,
    } : {}),
    result: r ?? null,
    ms: res.ms,
  };
}

/**
 * 배포 단계별 복구 지시 — 확장 `controller/automation/automationRecovery.ts` 의 표와 **같은 결론**을 유지할 것.
 * (확장을 거치지 않는 응답 경로에서도 같은 지시를 줘야 호출자가 경로마다 다르게 행동하지 않는다.)
 */
function deployPhaseRecovery(failedPhase, failedStatusCode, failedStatusMessage) {
  // 업로드 중 FTP 타임아웃(2026-11-05) — 일반 UPLOAD 의 "같은 요청 재시도" 대신 먼저 관측한다.
  if (isUploadTimeoutFailure(failedPhase, failedStatusMessage)) return uploadTimeoutRecovery();
  if (isUploadConnectionLostFailure(failedPhase, failedStatusMessage)) return uploadConnectionLostRecovery();
  // -744 *Invalid start procedure* = ProjectStart 없는 그룹을 Start 했다. 같은 요청을 되풀이하면 그룹 Compile 만 또 일어난다.
  if (isNotRunnableStartFailure(failedPhase, failedStatusCode)) {
    return { action: 'RESOLVE_PROJECT', retryCurrentCommand: false, safeToRepeat: false, retryable: false,
      detail: '-744 *Invalid start procedure* — 대상이 ProjectStart 없는 그룹(라이브러리)이다. **같은 요청을 되풀이하지 말고** project_target 으로 '
        + '실행 가능한 프로젝트를 지정할 것. 이 Start 가 그룹을 컴파일했으므로 이 부팅의 Unload 는 confirm 이 필요하다.' };
  }
  switch (failedPhase) {
    case 'LOCKED':
      return { action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: true, detail: '다른 배포가 진행 중이다(제어기에 아무것도 보내지 않았다). **다른 명령으로 우회하지 말고** operation_status 로 그 작업을 확인한 뒤 끝나고 다시 보낼 것.' };
    case 'IN_PROGRESS':
      return { action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: true, detail: '같은 요청의 배포가 이미 돌고 있다. operationId 로 결과를 확인할 것 — 다시 보내도 같은 응답이 온다.' };
	case 'CANCELLED':
		return { action: 'NONE', retryCurrentCommand: false, safeToRepeat: false, detail: '사용자 또는 디버그 정지 요청으로 배포가 취소됐다. 자동 재실행하지 말고 사용자의 다음 지시를 따를 것.' };
    case 'COMPILE':
      return { action: 'NONE', retryCurrentCommand: false, safeToRepeat: false, detail: '컴파일 에러다. compileErrors 의 위치를 고친 뒤 다시 배포할 것 — 되풀이해도 같은 결과다.' };
    case 'COMPILE_DEFERRED':
      return { action: 'NONE', retryCurrentCommand: false, safeToRepeat: true, detail: '업로드는 끝났고 쓰레드가 있어 Compile 만 보류됐다. 쓰레드를 정지한 뒤 컴파일할 것 — 다시 업로드할 필요는 없다.' };
    case 'THREAD_CHECK':
      return { action: 'ASK_USER', retryCurrentCommand: false, safeToRepeat: true, detail: '실행 중인 쓰레드가 있어 Compile 을 보내지 않았다(업로드는 끝났다). 정지해도 되는지 사용자에게 확인할 것.' };
    case 'AUTO_GATE':
      return { action: 'NONE', retryCurrentCommand: false, safeToRepeat: true, detail: '자동 게이트 조건이 맞지 않아 업로드하지 않았다(제어기를 건드리지 않음). build 모드로 명시 배포할 것.' };
    case 'CONTROLLER_CHECK':
      return { action: 'ASK_USER', retryCurrentCommand: false, safeToRepeat: true, detail: '업로드 전 확인에서 상대가 PA 제어기인지 확인하지 못해 아무것도 올리지 않았다(CONTROLLER_UNVERIFIED). reasons 를 사용자에게 보여 주고 controller_status 로 관측한 뒤 원인이 풀리면 다시 보낼 것. 우회 업로드 금지.' };
    case 'UPLOAD':
      return { action: 'RETRY_SAME_REQUEST', retryCurrentCommand: true, safeToRepeat: true, detail: '업로드 단계에서 중단됐다. 원인(FTP 연결·경로)을 확인한 뒤 같은 요청을 다시 보내도 된다.' };
    case 'START':
      return { action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: false, detail: 'Start 단계에서 중단됐다. **다시 Start 하지 말고** show_threads 로 상태를 먼저 관측할 것(이미 실행됐을 수 있다).' };
    case 'STOP':
      return { action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: false, detail: '정지 단계에서 중단됐다. 쓰레드 상태를 관측한 뒤 판단할 것 — -752 는 비치명이고 정지가 진행 중일 수 있다.' };
    default:
      return { action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: false, detail: '분류되지 않은 단계에서 중단됐다. 되풀이하기 전에 제어기·작업 상태를 관측할 것.' };
  }
}

tool('deploy_project',
  '로컬 프로젝트를 제어기에 올린다(확장 경유 — FTP 업로드는 1402 콘솔로 불가). **대상은 인자/세션 대상으로 결정되고 UI 는 뜨지 않는다.** ' +
  'mode: `build`(기본 — 정지 후 /GPL 전체 업로드 + Compile, Start 없음) · `quick`(변경분만 업로드 + Compile, 정지 생략 — 에러 확인용) · ' +
	'`upload`(/GPL 업로드만 — Stop/Compile/Start 없음, 실행 중 프로그램 유지) · ' +
  '`upload-start`(업로드 + Start, 별도 Compile 생략 — Start 의 -compile 이 컴파일). ' +
	'같은 제어기에 여러 요청이 들어오면 확장이 등록 순서대로 대기열에서 실행한다. ' +
  '대상을 정할 수 없으면 `{ok:false, error:"PROJECT_AMBIGUOUS", candidates:[…]}` 가 오므로 사용자에게 묻거나 project 를 지정할 것. ' +
  '미저장 편집기 문서가 있으면 `UNSAVED_FILES` 로 멈춘다(업로드는 디스크 내용을 올리므로) — 저장해도 되면 saveDirty=true. ' +
  '`upload-start` 는 로봇이 움직일 수 있어 사용자 확인이 필요하다: 확인을 받은 뒤 confirmStart=true 로 호출하지 않으면 ' +
  '`INTERACTIVE_UI_REQUIRED` 가 온다(모달을 띄우지 않는다). [upload-start 는 모션 영향 가능]',
  {
    mode: z.enum(['build', 'quick', 'upload', 'upload-start']).optional().describe('기본 build'),
    project: z.string().optional().describe('프로젝트 이름. 생략하면 세션 대상(project_target) 또는 확장의 자동 결정'),
    projectDir: z.string().optional().describe('프로젝트 폴더 경로'),
    projectFile: z.string().optional().describe('.gpr 또는 프로젝트 안의 소스 파일 경로'),
    saveDirty: z.boolean().optional().describe('true면 대상 폴더의 미저장 편집기 문서를 저장하고 계속(기본 false → UNSAVED_FILES)'),
    confirmStart: z.boolean().optional().describe('upload-start 전용 — 사용자에게 실행 확인을 이미 받았음을 단언'),
    ignoreCompileStale: z.boolean().optional().describe('컴파일 미검증 상태여도 진행'),
    timeoutMs: z.number().int().min(5000).max(600000).optional().describe('확장 명령 응답 대기(ms, 기본 240000 — 업로드+컴파일은 오래 걸린다)'),
    idempotencyKey: z.string().optional().describe('같은 키의 배포가 진행 중이면 새로 시작하지 않는다. 생략하면 (명령+대상 폴더)로 자동 생성'),
    verbose: z.boolean().optional().describe('true면 결과 본문 원문(해시·전체 목록 포함). 기본은 축약본 — 판단에 필요한 필드는 모두 남는다'),
    extensionInstanceId: z.string().optional().describe('배포를 수행할 VS Code 창을 직접 지정. 생략하면 projectDir 를 품은 창. `CONSOLE_HELD_BY_OTHER_WINDOW` 에서 점유 창에 배포를 넘길 때 그 창의 id 를 준다 — 그 창의 워크스페이스 설정·편집기 상태가 적용된다'),
    preprocess: z.union([
      z.literal(false),
      z.object({
        stripComments: z.boolean().optional(),
        trimWhitespace: z.boolean().optional(),
        excludeUnreachableLibraryFiles: z.boolean().optional(),
        removeUnusedMembers: z.boolean().optional(),
        keepFiles: z.array(z.string()).optional(),
      }),
    ]).optional().describe('배포 전처리 이번 호출만 덮어쓰기(설정 gpl.deploy.preprocess 위에 얹음, false=끔). 메모리 절약용 — 워크스페이스 밖 사본을 '
      + '올린다(줄 번호 유지). stripComments=주석 제거, trimWhitespace=들여쓰기·줄 끝 공백 제거, excludeUnreachableLibraryFiles=실행 프로젝트에서 '
      + '이름으로 닿지 않는 라이브러리 파일 제외, removeUnusedMembers=라이브러리 안의 닿지 않는 선언(Sub·Function·Class·Const…)을 빈 줄로, '
      + 'keepFiles=늘 남길 파일/Module/선언(Name·Container.Name). 결과는 result.preprocess(줄인 바이트·제외 파일·removedMembers)'),
  },
  async ({ mode, project, projectDir, projectFile, saveDirty, confirmStart, ignoreCompileStale, timeoutMs, idempotencyKey, verbose, preprocess, extensionInstanceId: explicitInstanceId }) => {
    const m = mode ?? 'build';
    const command = m === 'quick'
		? 'gpl.quickCompile'
		: m === 'upload' ? 'gpl.uploadOnly' : m === 'upload-start' ? 'gpl.uploadStart' : 'gpl.deploy';
    const targetArgs = deployTargetArgs({ project, projectDir, projectFile }, sessionTarget);
    // 대상 출처 — 인자 없는 호출이 배포가 정한 세션 대상으로 가면 project_target 으로 고정한 것과 구분해 알린다.
    const targetSource = (project || projectDir || projectFile) ? 'argument' : targetSourceOf(undefined, sessionTarget);
    const args = {
      // 대상을 항상 명시해 보낸다 — 확장이 active editor 를 보거나 QuickPick 을 열 이유를 없앤다(§18·§22).
      // 명시 projectDir/projectFile에는 세션의 다른 프로젝트 이름을 섞지 않는다(예: Lib 폴더 + COM_Probe 이름).
      ...targetArgs,
      saveDirty: saveDirty === true ? true : undefined,
      confirmStart: confirmStart === true ? true : undefined,
      ignoreCompileStale: ignoreCompileStale === true ? true : undefined,
      // 같은 키의 배포가 이미 돌고 있으면 확장이 두 번째를 시작하지 않는다(§10). 키를 주지 않으면
      // 확장이 (명령 + 대상 폴더)로 만든다 — 여기서 굳이 무작위 키를 만들면 중복 방지가 꺼진다.
      idempotencyKey: idempotencyKey ?? undefined,
      preprocess: preprocess ?? undefined,
    };
    if (!args.project && !args.projectDir && !args.projectFile) {
      return textResult({
        ok: false,
        error: 'PROJECT_TARGET_REQUIRED',
        detail: '작업 대상이 정해지지 않았습니다. 먼저 project_target에 projectDir을 지정하고 성공 응답을 확인하세요.',
        sent: false,
        outcome: SEND_OUTCOME_NOT_SENT,
      });
    }
    // 어느 창이 이 배포를 수행할지 먼저 정한다(§6). 창이 여럿인데 특정할 수 없으면 보내지 않는다 —
    // 종전에는 요청을 공용 큐에 던져 **먼저 집은 창**이 실행했고, 다른 워크스페이스의 창이 남의 배포를 할 수 있었다.
    const instances = listExtensionInstances(currentHost(), {});
    let instanceId;
    /** 배포를 수행할 창의 presence — 끝난 뒤 연결 상태(consoleKept)와 점유 창 판정에 쓴다. */
    let deployWindow = null;
    if (explicitInstanceId) {
      // 창을 직접 지정 — IP 로 거르지 않는다(점유 창에 배포를 넘기는 길, 11-13).
      const pick = resolveExtensionInstance(undefined, { instanceId: explicitInstanceId });
      if (!pick.ok) {
        return textResult({
          ok: false, mode: m, command, error: pick.error, detail: pick.detail, candidates: pick.candidates, sent: false, outcome: SEND_OUTCOME_NOT_SENT,
          recovery: { action: 'RESOLVE_EXTENSION', retryCurrentCommand: false, detail: 'extension_list 로 살아 있는 창의 id 를 확인할 것.' },
          transport: transportInfo(),
        });
      }
      instanceId = pick.instance.extensionInstanceId;
      deployWindow = pick.instance;
    } else if (instances.length > 0) {
      const pick = resolveExtensionInstance(currentHost(), { projectDir: args.projectDir ?? sessionTarget?.dir ?? undefined });
      if (!pick.ok && instances.length > 1) {
        return textResult({
          ok: false, mode: m, command,
          error: pick.error,
          detail: pick.detail,
          candidates: pick.candidates,
          recovery: {
            action: 'RESOLVE_EXTENSION',
            retryCurrentCommand: false,
            detail: '배포를 수행할 VS Code 창을 특정해야 한다. projectDir 를 주거나 사용자에게 어느 창인지 물을 것 — '
              + '창을 하나만 남기라고 요구하는 것은 임시 회피다.',
          },
          transport: transportInfo(),
        });
      }
      instanceId = pick.ok ? pick.instance.extensionInstanceId : undefined;
      deployWindow = pick.ok ? pick.instance : null;
    }
    // 대상 창이 제어기에 연결돼 있지 않은데 같은 제어기를 **다른 창이 쥐고 있으면** 보내지 않는다 — 1402 는 단일 클라이언트라
    // 그 창이 접속하면 항상 거부되고(ECONNREFUSED), 종전에는 이것이 CONTROLLER_UNVERIFIED 로만 보여 원인이 가려졌다(11-13).
    // 점유 창으로 자동 라우팅하지 않는다: 배포는 실행 창의 워크스페이스 설정(gpl.deploy.preprocess 등)과 편집기 상태(saveDirty)를 쓰므로
    // 조용히 창을 바꾸면 결과가 달라진다 — 호출자가 extensionInstanceId 로 명시해 넘긴다.
    if (!explicitInstanceId && deployWindow && deployWindow.connected === false) {
      const holder = findConsoleHolder(listExtensionInstances(undefined, {}), {
        excludeId: deployWindow.extensionInstanceId, ip: deployWindow.ip, port: deployWindow.port,
      });
      if (holder) {
        logLine(`  deploy 전송 안 함 | CONSOLE_HELD_BY_OTHER_WINDOW (대상 창 ${deployWindow.extensionInstanceId}, 점유 창 ${holder.extensionInstanceId})`);
        return textResult({ ...consoleHeldResult({ window: deployWindow, holder, ip: deployWindow.ip, port: deployWindow.port, action: 'deploy' }), mode: m, command, transport: transportInfo() });
      }
    }
    const requestedAt = Date.now();
    let res;
    try {
      res = await callExtension(command, args, { timeoutMs: timeoutMs ?? 240_000, instanceId });
    } catch (err) {
      return textResult({
        ok: false, mode: m, command,
        error: 'bridge-unavailable',
        detail: err?.message ?? String(err),
        hostMismatch: err?.hostMismatch ?? null,
        hint: err?.hostMismatch
          ? '확장은 떠 있으나 이 MCP 와 제어기 주소가 다르다(hostMismatch) — 확장 확인이 아니라 .mcp.json 의 GPL_HOST 를 고칠 일이다.'
          : 'extension_status 로 확장 브리지를 확인할 것. 확장 없이는 파일 업로드가 불가하다(1402 콘솔은 Compile/Start 만 가능).',
      });
    }
    // 응답 대기가 끊긴 경우 — 확장이 이미 요청을 집어 갔다면 배포는 **계속 진행 중**이다.
    // 종전에는 여기서 결과가 사라져 AI 가 같은 배포를 다시 보내거나 "실패"로 보고했다(§9·§16).
    if (!res?.ok && res?.error === 'bridge-timeout') {
      // 응답 파일이 오지 않아도 작업 기록은 남는다 — 이 요청 뒤에 만들어진 같은 대상의 기록이 이미 끝났으면 **그 결과를
      // 여기서 바로 돌려준다**(개선 요청 §6: 완료된 배포가 300초 타임아웃으로 보고돼 operation_status 를 두 번 더 불렀다).
      const sameTarget = (r) => !args.projectDir || r.projectDir === args.projectDir;
      const sinceRequest = listOperations({ controllerId: currentHost() })
        .filter((r) => sameTarget(r) && r.createdAt >= requestedAt - 2000);
      const finished = sinceRequest.find((r) => isTerminalOperationState(r.state));
      if (finished) {
        logLine(`  deploy 응답 유실 → 작업 기록 ${finished.operationId}(${finished.state}) 으로 복구`);
        for (const line of extensionCommandLogLines(finished.result)) {
          extCmdSeq++;
          logLine(`  1402(확장)> ${line}`);
        }
        const targetUpdate = finished.state === 'COMPLETED'
          ? applyDeploySessionTarget(finished.projectName || args.project, finished.projectDir ?? args.projectDir ?? null)
          : {};
        return textResult(operationDetailResult(finished, {
          verbose: verbose === true,
          extra: {
            mode: m, command, targetSource, ...targetUpdate,
            recoveredFrom: 'operation-record',
            note: `확장의 응답 전달이 ${res.detail ?? 'bridge-timeout'} 로 끊겼지만 작업 기록은 이미 끝나 있어 그 결과를 돌려준다 — operation_status 재조회 불필요.`,
            transport: transportInfo(),
          },
        }));
      }
      const running = sinceRequest.find((r) => r.state === 'RUNNING' || r.state === 'QUEUED')
        ?? listOperations({ controllerId: currentHost() }).find((r) => (r.state === 'RUNNING' || r.state === 'QUEUED') && sameTarget(r));
      return textResult({
        ok: false,
        mode: m,
        command,
        error: 'BRIDGE_REQUEST_TIMEOUT',
        detail: res.detail,
        sent: res.sent === true,
        requestId: res.requestId ?? null,
        operationId: running?.operationId ?? null,
        operation: running ? { state: running.state, phase: running.phase, summary: describeOperation(running) } : null,
        recovery: res.sent === false
          ? { action: 'RETRY_SAME_REQUEST', retryCurrentCommand: true, detail: '확장이 요청을 집어 가지 않아 실행되지 않았다 — 같은 요청을 다시 보내도 안전하다.' }
          : { action: 'CHECK_OPERATION', retryCurrentCommand: false, detail: '배포는 진행 중이다. **다시 배포하지 말고** wait_operation 으로 끝나길 한 번 기다릴 것(폴링 금지).' },
        next: res.sent === false ? 'retry' : 'wait_operation',
        transport: transportInfo(),
      });
    }
    const out = deployOutcome(m, command, res);
    // 확장이 대신 보낸 Compile 과 그 결과를 세션 로그에 남긴다 — deploy 항목이 "1402 0회" 로만 찍혀 사고 조사에 쓸 수 없었다.
    const deployResultBody = res?.ok && res.result && typeof res.result === 'object' ? res.result : null;
    for (const line of extensionCommandLogLines(deployResultBody)) {
      extCmdSeq++;
      logLine(`  1402(확장)> ${line}`);
    }
    if (deployResultBody?.compileAborted) {
      lastDisruptiveFailure = { command: deployResultBody.compileAborted.command, kind: 'reset', at: Date.now() };
    }
    // 완료 결과를 **여기서 전달했음**을 기록한다 — 같은 operationId 의 operation_status 재조회는 redundant 로 짧게 끝난다(§1-EP).
    const opId = out.result && typeof out.result === 'object' ? out.result.operationId : null;
    let targetUpdate = {};
    if (out.ok) {
      // 성공한 대상만 세션 대상 후보다 — 실패(PROJECT_AMBIGUOUS 등)는 대상을 바꾸지 않는다(§3.2). 실행 불가 그룹은 세션 대상이
      // 되지 않고, project_target 으로 고정한 대상은 바꾸지 않는다(configuredTarget.sessionTargetAfterDeploy).
      const name = (out.result && typeof out.result === 'object' && typeof out.result.projectName === 'string' && out.result.projectName)
        || args.project;
      const dir = args.projectDir ?? (opId ? readOperation(opId)?.projectDir : null) ?? null;
      targetUpdate = applyDeploySessionTarget(name, dir);
    }
    if (opId) deliveredResults.mark(opId, out.ok ? 'COMPLETED' : 'FAILED');
    const body = verbose === true || !out.result || typeof out.result !== 'object'
      ? out
      : { ...out, result: compactOperationResult(out.result) };
    // 연결된 확장 판이 모르는 옵션은 조용히 무시된다 — 결과에 흔적이 없으므로 판으로 알린다(11-17·11-18).
    const optionWarnings = unsupportedOptionWarnings({ preprocess }, deployWindow?.extensionVersion ?? bridgeState.presence?.extensionVersion);
    // 배포를 수행한 창이 끝난 뒤에도 미연결이면 후속 조회·Start 가 막힌다 — 응답에서 먼저 알린다(12-03).
    const windowState = deployWindow
      ? deployWindowState(deployWindow, listExtensionInstances(undefined, {}).find((p) => p.extensionInstanceId === deployWindow.extensionInstanceId))
      : null;
    return textResult({
      ...body,
      ...(optionWarnings.length > 0 ? { precheckWarnings: optionWarnings } : {}),
      ...(windowState?.consoleKept === false ? { consoleKept: false, windowState: { window: windowState.window, nextStep: windowState.nextStep } } : {}),
      ...(out.ok ? {
        next: 'none',
        hint: '배포가 끝났고 결과는 이 응답에 다 있다 — operation_status 재조회나 Show Memory 같은 재확인 없이 다음 단계로 진행할 것.',
      } : {}),
      targetSent: args,
      targetSource,
      ...targetUpdate,
      ...(out.ok ? await identityProbe.fields() : {}),
      extensionInstanceId: instanceId ?? null,
      transport: transportInfo(),
    });
  });

/**
 * 배포 성공 뒤 세션 대상 갱신 — 바뀌면 `sessionTargetChanged:{from,to}`, 바꾸지 않았으면 `sessionTargetKept` 로 알린다.
 * 실행 가능 여부는 대상 폴더의 `.gpr` 로 본다(모르면 null — 종전처럼 받아들이되 바뀐 사실은 알린다).
 */
function applyDeploySessionTarget(name, dir) {
  const info = readGprInfo(dir);
  const r = sessionTargetAfterDeploy(sessionTarget, { project: name, dir, runnable: info ? info.runnable : null });
  sessionTarget = r.target;
  if (r.change) {
    logLine(`  session-target ${r.change.from ?? '(없음)'} → ${r.change.to} (deploy)`);
    return { sessionTargetChanged: r.change };
  }
  if (r.kept) {
    return {
      sessionTargetKept: {
        ...r.kept,
        current: sessionTarget?.project ?? null,
        hint: r.kept.reason === 'non-runnable'
          ? `${r.kept.project} 는 ProjectStart 없는 그룹이라 세션 대상이 되지 않았다 — 인자 없는 호출은 계속 ${sessionTarget?.project ?? '(미확정)'} 로 간다.`
          : `세션 대상은 project_target 으로 고정한 ${sessionTarget?.project} 그대로다 — 바꾸려면 project_target 을 다시 부를 것.`,
      },
    };
  }
  return {};
}

tool('diagnostic_snapshot',
  '자동화가 어긋났을 때 **관계 전체를 한 번에** 본다(2026-09-10 개선안 §22): 살아 있는 VS Code 창 목록 · 진행 중/최근 작업 · ' +
  '배포 잠금 보유자 · 세션 대상 프로젝트 · 현재 전송 경로. **제어기에 명령을 보내지 않는다**(파일과 presence 만 읽는다) — ' +
  '"왜 엉뚱한 프로젝트가 올라갔지", "왜 LOCKED 지"를 추측하지 말고 이것으로 확인할 것. ' +
  '예외: includeStack=true 면 읽기 전용 Show Thread -stack 1회로 쓰레드별 스택 사용량(stackUsage, 90% 이상 경고)을 더한다.',
  { includeStack: z.boolean().optional().describe('true면 Show Thread -stack 을 1회 보내 stackUsage 를 포함(기본 false — 명령 미전송)') },
  async ({ includeStack }) => {
    const instances = listExtensionInstances(currentHost(), {});
    const ops = listOperations({ controllerId: currentHost() });
    const lock = readDeployLock(currentHost());
    const active = ops.filter((r) => r.state === 'RUNNING' || r.state === 'QUEUED');
    return textResult({
      ok: true,
      controller: { id: currentHost(), port: currentPort() },
      sessionTarget,
      ...(includeStack === true ? { stackUsage: await probeStackUsage() } : {}),
      // 이 제어기를 보는 창이 없을 때 다른 IP 의 창(§1-ES) — extensions 가 비었는데 이것이 있으면 주소 불일치다.
      hostMismatch: instances.length === 0
        ? describeHostMismatch(currentHost(), { projectDir: sessionTarget?.dir ?? undefined })
        : null,
      extensions: instances.map((p) => ({
        extensionInstanceId: p.extensionInstanceId,
        pid: p.pid,
        workspace: p.workspace ?? null,
        workspaceFolders: p.workspaceFolders ?? [],
        connected: !!p.connected,
        debugSessionActive: !!p.debugSessionActive,
        leader: !!p.leader,
        bridgeHealth: bridgeHealthSummary(p),
      })),
      deployLock: lock
        ? {
          owner: lock.owner,
          stage: lock.stage,
          pid: lock.pid,
          host: lock.host,
          // v2 레코드는 무슨 작업이 잡고 있는지까지 말해 준다(§7.2) — 구버전 레코드면 null 이다.
          operationId: lock.operationId ?? null,
          extensionInstanceId: lock.extensionInstanceId ?? null,
          projectDir: lock.projectDir ?? null,
          summary: describeDeployLock(lock),
        }
        : null,
      activeOperations: active.map((r) => ({ operationId: r.operationId, type: r.type, state: r.state, phase: r.phase, projectDir: r.projectDir ?? null, extensionInstanceId: r.extensionInstanceId ?? null })),
      recentOperations: ops.slice(0, 5).map((r) => ({ operationId: r.operationId, type: r.type, state: r.state, summary: describeOperation(r) })),
      transport: transportInfo(),
      reading: [
        instances.length > 1 ? `창이 ${instances.length}개다 — 배포 대상 창을 extension_resolve 로 특정할 것.` : null,
        lock && !lock.operationId ? '잠금 레코드가 구버전(작업 id 없음)이다 — 확장을 갱신하면 어느 작업이 잡고 있는지 보인다.' : null,
        active.length > 0 ? `진행·대기 작업 ${active.length}건 — 새 배포 요청은 대기열 뒤에 등록된다. operation_status 로 순서를 확인할 것.` : null,
        sessionTarget && !sessionTarget.verified ? '세션 대상이 워크스페이스에서 확인되지 않은 이름이다(확장 브리지 없이 고정됨).' : null,
      ].filter(Boolean),
    });
  });

tool('operation_status',
  '배포·컴파일 같은 **장시간 작업의 진행 상황과 결과**를 확인한다(2026-09-10 개선안 §8·§11). ' +
  '`deploy_project` 응답 대기가 끊겼을 때 **같은 배포를 다시 보내지 말고 이 도구로 확인할 것** — 확장은 계속 진행 중이고 ' +
  '결과는 파일에 남는다(이 서버가 재시작돼도 조회된다). operationId 를 생략하면 최근 작업 목록. ' +
  '`state`: RUNNING(진행 중) · COMPLETED · FAILED · CANCELLED · **UNKNOWN**. ' +
  '**UNKNOWN 은 실패가 아니라 결과 미확정이다**(작업하던 프로세스의 생존 신호가 끊김) — 자동 재실행 금지, ' +
  'recovery.action 을 따를 것.',
  {
    operationId: z.string().optional().describe('조회할 작업 id(deploy_project 응답의 operationId)'),
    activeOnly: z.boolean().optional().describe('true면 진행 중인 것만'),
    limit: z.number().int().min(1).max(100).optional().describe('목록 개수(기본 10)'),
    verbose: z.boolean().optional().describe('true면 기록 원문(projectDir·pid·host·해시 포함). 기본은 축약본 + 결과 요약 한 줄'),
  },
  async ({ operationId, activeOnly, limit, verbose }) => {
    if (operationId) {
      const rec = readOperation(operationId);
      if (!rec) {
        return textResult({
          ok: false,
          error: 'OPERATION_UNKNOWN',
          operationId,
          detail: `작업 '${operationId}' 기록이 없다(오래돼 정리됐거나 id 가 다르다). 기록이 없다는 것은 실패했다는 뜻이 아니다.`,
          recovery: { action: 'CHECK_OPERATION', retryCurrentCommand: false, detail: 'operation_status 를 인자 없이 불러 최근 작업 목록을 확인하거나, show_threads 로 제어기 상태를 관측할 것.' },
        });
      }
      return textResult(operationDetailResult(rec, { verbose: verbose === true }));
    }
    const all = listOperations({ controllerId: currentHost() }).filter((r) => activeOnly !== true || r.state === 'RUNNING' || r.state === 'QUEUED');
    const shown = all.slice(0, limit ?? 10);
    const running = shown.filter((r) => r.state === 'RUNNING' || r.state === 'QUEUED');
    return textResult({
      ok: true,
      controllerId: currentHost(),
      count: all.length,
      // 목록 항목에 결과 요약 한 줄(uploaded/compileErrors/inSync)이 있어 상세 재조회가 필요 없다(개선 요청 §7).
      operations: shown.map((r) => (verbose === true
        ? { ...compactOperation(r), projectDir: r.projectDir ?? null, extensionInstanceId: r.extensionInstanceId ?? null, pid: r.pid, host: r.host }
        : compactOperation(r))),
      next: running.length > 0 ? 'wait_operation' : 'none',
      hint: running.length > 0
        ? `진행·대기 중 ${running.length}건 — 새 배포 요청은 대기열 뒤에 등록된다. 반복 조회 대신 wait_operation({ operationId: "${running[0].operationId}" }) 으로 끝나길 한 번 기다릴 것.`
        : '진행 중인 작업이 없다. 완료 결과의 본문이 필요하면 operationId 로 한 번만 조회할 것(이미 받은 결과는 redundant 로 돌아온다).',
    });
  });

tool('wait_operation',
  '배포·컴파일 작업이 **끝날 때까지 서버가 대신 기다렸다가** 결과를 한 번에 돌려준다(폴링 금지 — operation_status 를 반복 호출하지 말 것). ' +
  '`operationId` 생략 시 진행 중인 최신 작업. 끝나면 operation_status 상세와 같은 모양(result·recovery·next), ' +
  'timeoutMs 안에 안 끝나면 `{ok:false, error:"WAIT_TIMEOUT", operation}` 로 현재 상태를 준다(실패가 아니다 — 다시 wait_operation). ' +
  'UNKNOWN(작업 프로세스 생존 신호 끊김)이면 즉시 반환한다.',
  {
    operationId: z.string().optional().describe('기다릴 작업 id. 생략하면 이 제어기의 진행 중 작업 중 최신 것'),
    timeoutMs: z.number().int().min(1000).max(600000).optional().describe('최대 대기(ms, 기본 120000)'),
    pollMs: z.number().int().min(100).max(10000).optional().describe('기록 파일 확인 간격(ms, 기본 500) — 제어기에는 아무것도 보내지 않는다'),
    verbose: z.boolean().optional().describe('true면 기록 원문'),
  },
  async ({ operationId, timeoutMs, pollMs, verbose }) => {
    let id = operationId;
    if (!id) {
      const active = listOperations({ controllerId: currentHost() }).find((r) => r.state === 'RUNNING' || r.state === 'QUEUED');
      if (!active) {
        const latest = listOperations({ controllerId: currentHost() })[0];
        return textResult(latest
          ? operationDetailResult(latest, { verbose: verbose === true, extra: { note: '진행 중인 작업이 없어 최신 완료 작업을 돌려준다.' } })
          : { ok: false, error: 'NO_OPERATION', detail: '이 제어기의 작업 기록이 없다.', next: 'none' });
      }
      id = active.operationId;
    }
    const deadline = Date.now() + (timeoutMs ?? 120_000);
    const interval = pollMs ?? 500;
    let rec = readOperation(id);
    if (!rec) {
      return textResult({ ok: false, error: 'OPERATION_UNKNOWN', operationId: id, detail: `작업 '${id}' 기록이 없다.`, next: 'none' });
    }
    const t0 = Date.now();
    while (!isTerminalOperationState(rec.state) && rec.state !== 'UNKNOWN' && Date.now() < deadline) {
      await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
      rec = readOperation(id) ?? rec;
    }
    const waitedMs = Date.now() - t0;
    if (!isTerminalOperationState(rec.state) && rec.state !== 'UNKNOWN') {
      return textResult({
        ok: false,
        error: 'WAIT_TIMEOUT',
        operationId: id,
        waitedMs,
        operation: verbose === true ? rec : compactOperationRecord(rec),
        summary: describeOperation(rec),
        recovery: operationRecovery(rec),
        next: 'wait_operation',
        hint: `${Math.round(waitedMs / 1000)}초 안에 끝나지 않았다(${rec.phase}). 실패가 아니다 — 같은 인자로 wait_operation 을 다시 부를 것.`,
      });
    }
    return textResult(operationDetailResult(rec, { verbose: verbose === true, extra: { waitedMs } }));
  });

// ── 컴파일/실행 ───────────────────────────────────────────────────────────
tool('compile_project',
  '프로젝트를 컴파일한다(Compile) — 에러 확인용. 성공/실패는 STATUS로만 판정하고, 실패 시 에러 라인을 파싱해 돌려준다. ' +
  '실행이 목적이면 이 도구 대신 start_project만 호출할 것(start_project가 -compile로 컴파일까지 한다 — Compile 직후 Start 연속 호출 금지).',
  { project: z.string().optional().describe('프로젝트명. 생략하면 project_target으로 고정한 세션 대상') },
  async ({ project }) => {
    const cmd = `Compile ${proj(project)}`;
    const t0 = Date.now();
    let raw;
    try {
      raw = await sendGuarded(cmd, compilerCommandOptions(TIMEOUT));
    } catch (err) {
      noteDisruptiveFailure(cmd, err);
      // 소켓 리셋으로 끊긴 Compile 은 컴파일 에러가 아니다(2026-10-22 사고) — 짧은 생존 확인 한 번으로 controllerHealth 를 채운다.
      const aborted = classifyCompileAbortError(cmd, err, Date.now() - t0);
      if (!aborted) return textResult(commandFailureResult(cmd, err));
      let probeRaw = null;
      let probeError = null;
      try { probeRaw = await sendGuarded('Show Thread -web', { timeoutMs: 5000 }); } catch (e) { probeError = e; }
      const controllerHealth = livenessFromProbe('Show Thread -web', { raw: probeRaw, error: probeError });
      return textResult({
        ...commandFailureResult(cmd, err),
        error: 'COMPILE_ABORTED',
        compileAborted: aborted,
        controllerHealth,
        hint: `${aborted.hint} — 같은 Compile 을 되풀이하지 말 것. controllerHealth=${controllerHealth.state}`
          + (controllerHealth.state === 'responsive' ? '' : ' — controller_status 로 관측한 뒤 사용자에게 제어기 상태를 확인할 것.'),
      });
    }
    const status = parseStatus(raw);
    const { errors, aggregate } = parseCompileErrors(raw);
    const confirmed = controllerResponseOutcome(status) === 'completed';
    return textResult({
      command: `Compile ${proj(project)}`,
      targetSource: targetSourceOf(project, sessionTarget),
      ok: confirmed && isSuccess(status),
      outcome: confirmed ? 'completed' : SEND_OUTCOME_UNKNOWN,
      status,
      errorCount: errors.length,
      errors,
      aggregate,
      ...(!confirmed ? { hint: 'Compile 응답이 </STATUS> 없이 끝나 결과 미확정이다. 같은 Compile을 자동 재전송하지 말고 응답 경로를 먼저 복구할 것.' } : {}),
    });
  });

tool('start_project',
  '프로젝트 실행을 시작한다(Start). stopOnEntry=true면 진입점에서 정지(-break -bex). [시뮬레이션 모드 권장] ' +
  '-compile로 컴파일까지 수행하므로 compile_project 직후 연속 호출하지 말 것(컴파일 중복, 한 번에 하나만). '
  + '-compile 없이 Start하면 제어기가 컴파일하지 않고 직전에 컴파일된 옛 바이너리를 실행한다(2026-09-10 실기 관측).',
  {
    project: z.string().optional(),
    stopOnEntry: z.boolean().optional().describe('진입점에서 멈춤(디버그 시작용)'),
  },
  async ({ project, stopOnEntry }) => {
    // 확장의 startCommand.buildStartCommand 와 같은 형태 — 문서 구문 순서(-bex → -break → -compile → -event).
    // `-compile` 이 없으면 제어기가 옛 바이너리를 실행하고, `-event` 가 없으면 1403 상태 이벤트가 오지 않는다.
    const name = proj(project);
    const cmd = stopOnEntry
      ? `Start ${name} -bex -break -compile -event`
      : `Start ${name} -compile -event`;
    const targetSource = targetSourceOf(project, sessionTarget);
    // 실행 불가(ProjectStart 없는 그룹)는 보내지 않는다 — 그룹을 컴파일한 뒤 -744 로 끝나고 이 부팅을 Unload 위험 상태로 만든다.
    // 판단 근거는 세션 대상 폴더의 .gpr 뿐이다(이름만 받은 다른 프로젝트는 확장의 전송 가드가 워크스페이스 .gpr 로 다시 본다).
    const gpr = sameName(name, sessionTarget?.project) ? readGprInfo(sessionTarget?.dir) : null;
    if (gpr && gpr.runnable === false) {
      const runnableCandidates = await runnableCandidateNames();
      return textResult({
        command: cmd, ok: false, error: PROJECT_NOT_RUNNABLE, sent: false, outcome: SEND_OUTCOME_NOT_SENT, targetSource,
        detail: notRunnableStartDetail(name, runnableCandidates), runnableCandidates,
        recovery: { action: 'RESOLVE_PROJECT', retryCurrentCommand: false, detail: 'project_target 으로 실행 가능한 프로젝트를 지정하거나 project 인자로 줄 것.' },
      });
    }
    // -compile 이 붙은 Start 는 제어기에서 컴파일까지 돌리므로 응답이 Compile 과 같다(pass 사이 수 초 침묵).
    // 기본 타임아웃(15 s)으로 받으면 compiler pass 도중 끊겨 결과 미확정이 된다 — compile_project 와 같은 상한을 쓴다.
    const result = await runCommand(cmd, compilerCommandOptions(TIMEOUT));
    if (result.status?.code === -744) {
      // -744 = 진입점 없음(그룹). 되풀이하면 그룹 Compile 만 또 일어난다 — 재시도 금지.
      return textResult({ ...result, targetSource, retryable: false,
        recovery: { action: 'RESOLVE_PROJECT', retryCurrentCommand: false, detail: '실행 가능한 프로젝트를 지정할 것. 이 Start 가 그룹을 컴파일했으므로 이 부팅의 Unload 는 confirm 이 필요하다.' } });
    }
    return textResult({ ...result, targetSource });
  });

/** 워크스페이스의 실행 가능 프로젝트 이름(확장 브리지가 있을 때만, 실패하면 빈 목록). */
async function runnableCandidateNames() {
  try {
    const res = await callExtension('gpl.automation.target', {}, { timeoutMs: 15_000 });
    const list = Array.isArray(res?.result?.candidates) ? res.result.candidates : [];
    return [...new Set(list.filter((c) => c && c.runnable).map((c) => c.project))];
  } catch {
    return [];
  }
}

tool('unload_project',
  '프로젝트를 메모리에서 제거한다(Unload). **`project` 를 생략하면 `project_target` 으로 고정한 세션 대상**을 내리고, 대상이 없으면 `UNLOAD_TARGET_REQUIRED` 로 거부한다 ' +
  '(2026-11-05: 종전의 "생략 = `Unload -all`" 폐기 — 인자 없는 호출이 전부를 내린 사고). **`Unload -all` 은 `all:true` 를 명시할 때만** 나간다(`project:"-all"` 도 같다). ' +
  '확장에 디버그 세션이 열려 있으면(`transport.extension.debugSessionActive`) 보내지 않고 `refused:"debug-session-active"` — 사용자 동의 뒤 `confirmDebugSession:true`. 보내기 전에 Show Thread -web 로 **그 프로젝트의 활성 쓰레드**를 확인하고, 있으면 ' +
  '-750 이 뻔하므로 보내지 않고 목록과 함께 거부한다(refused:"threads-active") — 먼저 stop_threads({ project }) 로 멈출 것. ' +
  '`Stop <project>` 는 동명 쓰레드 하나만 멈추므로 다른 이름의 쓰레드(LOG_SOCKET 등)가 남아 -750 이 반복되는 것이 전형이다(2026-10-14 실측). ' +
  '**응답이 없어 타임아웃하면 실패가 아니라 결과 미확정(outcome="unknown")으로 돌아온다** — 제어기가 실행했을 수도 있다. ' +
  '실측 2026-08-31: Unload 타임아웃 뒤 약 2.5분간 1402 새 연결이 거부되다가 재부팅 없이 정상 복귀했다. ' +
  '그 사이의 ECONNREFUSED를 제어기 다운의 증거로 쓰지 말고, 같은 명령을 곧바로 재전송하지 말 것 — ' +
  'recommendedAction(wait-and-probe)대로 기다린 뒤 show_threads / controller_status 로 관측할 것. ' +
  '기본 대기는 max(GPL_TIMEOUT_MS, 180 s) — 실행 뒤 Unload 는 힙 세그먼트 수에 비례해 수십 초 걸린다(2026-10-27 실측 18.4 s). ' +
  '**`project:"-all"` 은 /GPL 이 비어 있어야 보낸다** — 남은 프로젝트가 있으면 `refused:"gpl-not-empty"` 와 목록을 돌려주니 사용자 동의를 받아 ' +
  '`clear_remote_folder` 로 비운 뒤 다시 호출할 것(확장 UI 의 Unload -all 도 같은 순서, 2026-10-28). ' +
  'Unload 로 풀리는 메모리도 있다 — 2026-10-14 실측: 쓰레드를 다 멈춰도 Free 0.6 Mb 이던 것이 Unload 뒤 4.4 Mb(로드된 프로젝트가 쥔 힙). ' +
  '**같은 부팅에서 그룹(ProjectStart 없는 .gpr) Compile 이 있었으면 보내지 않고 `refused:"unload-after-group-compile"` 로 돌아온다** — ' +
  '이 조합은 6번 중 6번 명령 콘솔을 끊었고 재부팅이 필요했다. 사용자에게 위험을 알리고 **동의를 받은 뒤에만** `confirm:true` 로 다시 호출할 것. ' +
  '성공하면 `/GPL/<project>` 가 남았는지(`remoteFolder`) 함께 보고, 앱 Unload 로 폴더가 지워졌으면 `next:"redeploy"`(다시 Start 하면 -508).',
  {
    project: z.string().optional().describe('내릴 프로젝트 이름. 생략하면 project_target 으로 고정한 세션 대상(없으면 거부). "-all" 도 받지만 `all:true` 를 쓸 것'),
    all: z.boolean().optional().describe('true 면 `Unload -all`(로드된 프로젝트 전부 — /GPL 이 비어 있어야 보낸다). project 와 함께 줄 수 없다'),
    confirmDebugSession: z.boolean().optional().describe('디버그 세션이 열려 있다는 거부(refused:"debug-session-active")를 받고 사용자 동의를 받았을 때만 true'),
    timeoutMs: z.number().int().min(1000).max(600000).optional()
      .describe('응답 대기(ms). 생략하면 max(GPL_TIMEOUT_MS, 180000) — 실행 뒤 Unload 는 수십 초 걸리고, 타임아웃으로 소켓을 닫으면 1402 가 거부 상태로 남는다'),
    skipThreadCheck: z.boolean().optional()
      .describe('true 면 사전 쓰레드 확인 없이 바로 보낸다(Show Thread 의 project 열이 믿기 어려운 경우에만)'),
    skipGplCheck: z.boolean().optional()
      .describe('"-all" 전용. true 면 /GPL 이 비어 있는지 확인하지 않고 보낸다 — 사용자가 /GPL 을 그대로 두라고 한 경우에만'),
    confirm: z.boolean().optional()
      .describe('그룹 Compile 뒤 Unload 위험을 사용자가 알고 동의했음을 단언 — refused:"unload-after-group-compile" 를 받고 동의를 받았을 때만 true'),
  },
  async ({ project, all, timeoutMs, skipThreadCheck, skipGplCheck, confirm, confirmDebugSession }) => {
    // 2026-11-05: 생략을 `-all` 로 풀지 않는다(이전 2026-11-03 결정 폐기) — 명시 이름 > all:true > 세션 대상 > 거부.
    const resolved = resolveUnloadTarget({ project, all }, sessionTarget);
    if (!resolved.ok) {
      return textResult({
        ok: false, error: resolved.error, detail: resolved.detail, sent: false, outcome: SEND_OUTCOME_NOT_SENT,
        recovery: { action: 'ASK_USER', retryCurrentCommand: false, detail: 'project_target 으로 대상을 고정하거나 project 를 주고, 전부 내릴 때만 all:true 를 명시할 것.' },
      });
    }
    const name = resolved.all ? '-all' : proj(resolved.name);
    const targetSource = resolved.targetSource;
    const debugRefusal = await guardDebugSession('unload_project', { confirmDebugSession, action: `Unload ${name}` });
    if (debugRefusal) return debugRefusal;
    // 그룹 Compile 뒤 Unload — 확인 없이는 쓰레드 조회조차 하지 않고 돌려준다(보내지 않음).
    const risk = assessUnloadRisk(readUnloadRiskState(currentHost()), `Unload ${name}`);
    if (risk?.risky && confirm !== true) {
      return textResult(unloadRiskRefusalResult(risk, { project: name, targetSource }));
    }
    const unloadAll = isUnloadAllName(name);
    if (!skipThreadCheck) {
      // 읽기 전용 1회 — 실패하면(연결 등) 사전 확인 없이 진행한다. 거부는 제어기의 -750 이 대신한다. `-all` 은 어느 프로젝트든 활성이면 거부.
      const probe = await listThreads().catch(() => null);
      if (probe?.ok) {
        const active = probe.threads.filter((t) => isActiveThread(t) && (unloadAll || sameName(t.project, name)));
        if (active.length > 0) {
          return textResult({
            ok: false, refused: 'threads-active', project: name, sent: false, outcome: SEND_OUTCOME_NOT_SENT,
            activeThreads: active.map(compactThread),
            hint: unloadAll
              ? `Unload -all 은 활성 쓰레드가 하나라도 있으면 -750 으로 거부된다. 먼저 사용자 동의를 받아 stop_threads() 로 전부 멈춘 뒤 다시 호출할 것 ` +
                `(활성: ${active.map((t) => t.name).join(', ')}).`
              : `Unload 는 프로젝트의 쓰레드가 하나라도 활성이면 -750 으로 거부된다. 먼저 stop_threads({ project: "${name}" }) 로 ` +
                `위 쓰레드(${active.map((t) => t.name).join(', ')})를 멈춘 뒤 다시 호출할 것 — controller_command("Stop ${name}") 은 ` +
                '이름이 같은 쓰레드 하나만 멈춘다.',
          });
        }
      }
    }
    // `Unload -all` 은 /GPL 을 먼저 비운 뒤 보낸다(2026-10-28 사용자 결정 — 확장 UI 의 Unload -all 도 같은 순서). AI 경로는 삭제에
    // 사용자 동의가 필요하므로 여기서 지우지 않고, /GPL 에 프로젝트가 남아 있으면 보내지 않고 목록과 함께 돌려준다.
    if (unloadAll && skipGplCheck !== true) {
      const remote = await listRemoteProjectFolders();
      if (remote.exists === null) {
        return textResult({
          ok: false, refused: 'gpl-state-unknown', project: name, sent: false, outcome: SEND_OUTCOME_NOT_SENT,
          detail: `${remote.path ?? '/GPL'} 목록을 읽지 못해(${remote.reason ?? 'unknown'}) Unload -all 을 보내지 않았다 — ` +
            'list_remote_projects 로 확인한 뒤, 확인이 불가능하면 skipGplCheck:true 로 다시 호출할 것.',
        });
      }
      if (remote.names.length > 0) {
        return textResult({
          ok: false, refused: 'gpl-not-empty', project: name, sent: false, outcome: SEND_OUTCOME_NOT_SENT,
          remoteFolder: { path: remote.path, projects: remote.names },
          hint: `Unload -all 전에 ${remote.path} 을 비워야 한다(남은 프로젝트 ${remote.names.length}개: ${remote.names.join(', ')}). ` +
            '사용자에게 목록을 보여 주고 동의를 받은 뒤 clear_remote_folder({ confirm:true, names }) 로 비우고 다시 호출할 것. ' +
            '/GPL 을 그대로 둔 채 보내야 하는 특별한 이유가 있을 때만 skipGplCheck:true.',
        });
      }
    }
    const result = await runCommand(`Unload ${name}`, {
      // Unload 는 실행 뒤 수십 초 걸릴 수 있고(2026-10-27 실측 18.4 s), 짧은 타임아웃으로 소켓을 닫으면 1402 가 거부 상태로 남는다 —
      // 확장과 같은 하한(UNLOAD_TIMEOUT_MIN_MS)을 둔다.
      timeoutMs: timeoutMs ?? Math.max(TIMEOUT, UNLOAD_TIMEOUT_MIN_MS),
      ...(confirm === true ? { confirmUnloadRisk: true } : {}),
    });
    if (!(result.ok && result.status?.code === 0)) return textResult({ ...result, targetSource });
    // 4.2K5 실측(2026-10-22): 앱 프로젝트 Unload 는 /GPL/<앱> 폴더까지 지웠다(그룹 Lib 은 남음) — 다음 Start 가 -508 이 되기 전에 알린다.
    // `Unload -all` 은 /GPL/-all 같은 폴더가 없다 — 폴더 단위 판정·"다시 deploy" 문구는 프로젝트 하나를 내렸을 때만 의미가 있다.
    if (unloadAll) {
      return textResult({
        ...result,
        targetSource,
        scope: 'all',
        next: 'none',
        hint: '로드된 프로젝트를 전부 내렸다 — 다시 Start 하려면 deploy_project 로 프로젝트를 올릴 것(/GPL 이 비어 있으면 그대로 Start 하면 -508).',
      });
    }
    const remoteFolder = await remoteProjectFolderState(name);
    return textResult({
      ...result,
      targetSource,
      remoteFolder,
      ...(remoteFolder.exists === false ? {
        next: 'redeploy',
        hint: `Unload 뒤 ${remoteFolder.path} 가 없다 — 이 프로젝트를 다시 Start 하려면 먼저 deploy_project 로 다시 올릴 것(그대로 Start 하면 -508).`,
      } : remoteFolder.exists === true ? { next: 'none' } : {}),
    });
  });

/** `Unload -all` 의 대상 표기(대소문자 무시). */
const isUnloadAllName = (name) => String(name ?? '').trim().toLowerCase() === '-all';

/** `/GPL` 프로젝트 폴더 목록 — 확장 FTP(list_remote_projects 의 뒷단). 못 읽으면 `exists:null` + 사유. */
async function listRemoteProjectFolders() {
  try {
    const res = await callExtension('gpl.ai.debug.listRemoteProjects', {}, { timeoutMs: 40_000 });
    const r = res?.result;
    if (!res?.ok || !r || r.ok === false) {
      return { exists: null, path: r?.root ?? '/GPL', names: [], reason: r?.error ?? res?.error ?? 'bridge-failed', detail: r?.detail ?? res?.detail ?? null };
    }
    const names = (r.projects ?? []).map((p) => p.name).filter(Boolean);
    return { exists: names.length > 0, path: r.root ?? '/GPL', names };
  } catch (err) {
    return { exists: null, path: '/GPL', names: [], reason: 'bridge-unavailable', detail: err?.message ?? String(err) };
  }
}

/** Unload 뒤 `/GPL/<project>` 가 남았는지 — 확장 FTP(list_remote_projects 의 뒷단)로 본다. 모르면 exists:null. */
async function remoteProjectFolderState(name) {
  try {
    const res = await callExtension('gpl.ai.debug.listRemoteProjects', {}, { timeoutMs: 40_000 });
    const r = res?.result;
    if (!res?.ok || !r || r.ok === false) {
      return { exists: null, reason: r?.error ?? res?.error ?? 'bridge-failed', detail: r?.detail ?? res?.detail ?? null };
    }
    const root = r.root ?? '/GPL';
    return { path: `${root}/${name}`, exists: (r.projects ?? []).some((p) => sameName(p.name, name)) };
  } catch (err) {
    return { exists: null, reason: 'bridge-unavailable', detail: err?.message ?? String(err) };
  }
}

// ── 정지(Stop) ────────────────────────────────────────────────────────────
// 제어기의 `Stop <이름>` 은 **쓰레드 이름** 단위다 — `Stop MergeCode` 는 이름이 MergeCode 인 쓰레드 하나만 멈추고,
// 프로젝트가 `New Thread(…, "LOG_SOCKET")` 처럼 다른 이름으로 띄운 쓰레드는 그대로 Running 으로 남는다(2026-10-14 실측:
// 그 상태의 `Unload` 는 -750 "Invalid when thread active" 가 반복됐고, `Stop -all` 한 번에 즉시 정지했다).
// 그래서 이 도구는 프로젝트 단위 요청을 Show Thread -web 로 열거한 쓰레드 이름별 Stop 으로 풀어 보내고,
// STATUS 0/-752(접수)를 정지 완료로 보지 않고 Show Thread -web 폴링으로 확인한다 — 확장 controller/threads/threadStop.ts 와
// 같은 규약(접수 → settle → 1회 자동 재시도). GPL 에는 강제 kill 이 없으므로 재시도 뒤에도 남으면 진단으로 넘긴다.
const SETTLED_STATES = new Set(['Idle', 'Stopped', 'Error']);
const STOP_ACCEPTED_STATUS = new Set([0, -752]); // -752 "Timeout stopping thread" = 정지 진행 중(비치명)
const STOP_SETTLE_TIMEOUT_MS = 8000;
const STOP_SETTLE_POLL_MS = 300;

const sameName = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const isActiveThread = (t) => !SETTLED_STATES.has(t.state);

/** `Show Thread -web` 1회 → 구조화 목록. STATUS 실패면 `ok:false`(목록은 비움 — "쓰레드 없음"으로 읽지 말 것). */
async function listThreads() {
  const raw = await sendGuarded('Show Thread -web');
  const status = parseStatus(raw);
  if (!isSuccess(status)) return { ok: false, status, threads: [] };
  return { ok: true, status, threads: parseThreadList(raw).threads };
}

/** 정지 대상 결정 — thread 명시 > project 범위(열거된 활성 쓰레드) > 전체(`-all`). `names:null` 은 전체. */
async function resolveStopTargets({ thread, project }) {
  if (thread) return { mode: 'thread', ...partitionStopTargets([thread]) };
  if (project) {
    const probe = await listThreads();
    if (!probe.ok) return { mode: 'project', error: probe };
    const names = probe.threads.filter((t) => isActiveThread(t) && sameName(t.project, project)).map((t) => t.name);
    return { mode: 'project', ...partitionStopTargets(names), listed: probe.threads.map(compactThread) };
  }
  return { mode: 'all', commands: ['Stop -all'], names: null, skipped: [] };
}

/** 대상 쓰레드가 모두 정착(Idle/Stopped/Error 또는 목록에서 사라짐)할 때까지 폴링. */
async function waitThreadsSettle(names, { timeoutMs = STOP_SETTLE_TIMEOUT_MS, pollMs = STOP_SETTLE_POLL_MS } = {}) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let last = null;
  for (;;) {
    const probe = await listThreads().catch(() => null);
    if (probe?.ok) {
      last = probe.threads;
      const remaining = probe.threads.filter((t) => isActiveThread(t)
        && (names === null || names.some((n) => sameName(n, t.name))));
      if (remaining.length === 0) return { settled: true, unconfirmed: false, remaining: [], threads: probe.threads };
      if (Date.now() >= deadline) return { settled: false, unconfirmed: false, remaining: remaining.map(compactThread), threads: probe.threads };
    } else if (Date.now() >= deadline) {
      // 응답을 못 받았다 — "정지됐다"고 단정하지 않는다.
      return { settled: false, unconfirmed: true, remaining: [], threads: last ?? [] };
    }
    await sleep(pollMs);
  }
}

tool('stop_threads',
  '쓰레드를 정지한다(Stop) — 접수(STATUS 0/-752)와 정지 완료를 구분해 Show Thread -web 폴링으로 확인하고, 미정착이면 1회 자동 재전송한다. ' +
  '범위: thread → `Stop <thread>` 하나 · project → 그 프로젝트(Show Thread 의 project 열)의 활성 쓰레드를 열거해 이름별 Stop · 둘 다 생략 → `Stop -all`. ' +
  '범위를 생략한 전체 정지는 같은 제어기의 실행 중·대기 중 업로드/배포에도 취소를 요청해 이후 Compile/Start를 막는다. ' +
  '**제어기의 `Stop <이름>` 은 프로젝트가 아니라 쓰레드 이름 단위다** — `Stop MergeCode` 는 이름이 MergeCode 인 쓰레드만 멈추고, ' +
  '프로젝트가 다른 이름(`New Thread(…, "LOG_SOCKET")`)으로 띄운 쓰레드는 Running 으로 남아 Unload/Compile 이 -750 으로 거부된다(2026-10-14 실측). ' +
  '프로젝트 전체를 멈출 때는 controller_command("Stop <project>") 대신 이 도구를 project 범위 또는 전체로 쓸 것. ' +
  '단, 공식 Stop 구문에는 쓰레드 이름의 따옴표/이스케이프 형식이 없고 영숫자·`_` 이외 문자가 든 이름(`RWK[0]`·`TCPLSN:4000` 등)은 실기에서 -712였다. ' +
  '그런 이름은 임의 문법으로 보내지 않고 `skipped`로 보고하며, 전체 정지가 필요하면 사용자가 범위 없는 호출(Stop -all)을 명시해야 한다. ' +
  '범위 없는 전체 정지는 확장에 디버그 세션이 열려 있으면 `refused:"debug-session-active"` 로 거부된다(사용자 동의 뒤 `confirmDebugSession:true`). ' +
  'GPL 에는 강제 kill 이 없다 — 재시도 뒤에도 남는 쓰레드는 블로킹 I/O(Read/ReadLine)나 탈출 조건 없는 루프일 수 있으니 ' +
  'extension_command("gpl.controller.diagnoseStuckThread") 로 진단할 것(복구 후보만 제시, 자동 전송 없음). [정지 명령 — 돌던 프로그램·모션을 멈춘다]',
  {
    thread: z.string().optional().describe('쓰레드 이름(Show Thread 의 name 열). project 와 동시 지정 불가'),
    project: z.string().optional().describe('이 프로젝트(Show Thread 의 project 열)의 활성 쓰레드 전부. thread 와 동시 지정 불가'),
    timeoutMs: z.number().int().min(500).max(60000).optional()
      .describe(`정지 확인 폴링 상한(ms, 기본 ${STOP_SETTLE_TIMEOUT_MS}). 자동 재시도 1회에도 같은 값을 쓴다`),
    confirmDebugSession: z.boolean().optional()
      .describe('범위 없는 전체 정지(Stop -all) 전용. 디버그 세션이 열려 있다는 거부(refused:"debug-session-active")를 받고 사용자 동의를 받았을 때만 true'),
  },
  async ({ thread, project, timeoutMs, confirmDebugSession }) => {
    const threadName = thread?.trim() || undefined;
    const projectName = project?.trim() || undefined;
    if (threadName && projectName) {
      return textResult({ ok: false, error: 'invalid-args', detail: 'thread 와 project 는 동시에 줄 수 없다', sent: false, outcome: SEND_OUTCOME_NOT_SENT });
    }
    // 범위 없는 전체 정지(`Stop -all`)만 디버그 세션 가드를 거친다 — thread/project 범위는 대상이 좁아 그대로 보낸다.
    if (!threadName && !projectName) {
      const refused = await guardDebugSession('stop_threads', { confirmDebugSession, action: 'Stop -all' });
      if (refused) return refused;
    }
    const target = await resolveStopTargets({ thread: threadName, project: projectName });
    if (target.error) {
      return textResult({ ok: false, error: 'thread-list-failed', status: target.error.status, sent: false, outcome: SEND_OUTCOME_NOT_SENT,
        hint: 'Show Thread -web 가 실패해 대상을 열거하지 못했다. 전체 정지가 목적이면 범위 없이(= Stop -all) 다시 호출할 것.' });
    }
    if (target.commands.length === 0 && target.skipped?.length > 0) {
      return textResult({
        ok: false,
        error: 'unsupported-thread-name',
        mode: target.mode,
        sent: [],
        skipped: target.skipped,
        outcome: SEND_OUTCOME_NOT_SENT,
        hint: 'PA Stop 문법에서 이 이름을 표현할 따옴표/이스케이프 형식을 확인하지 못해 보내지 않았다. 전체 정지가 의도라면 사용자가 범위 없는 stop_threads() (= Stop -all)를 명시해야 한다.',
      });
    }
    if (target.commands.length === 0) {
      return textResult({ ok: true, mode: target.mode, alreadySettled: true, sent: [], threads: target.listed,
        hint: `프로젝트 ${projectName} 의 활성 쓰레드가 없다 — 보낼 Stop 이 없다. threads 의 project 열에 다른 이름으로 올라 있지 않은지 확인할 것.` });
    }
    const cancellations = target.mode === 'all'
      ? requestActiveDeployCancellation('MCP stop_threads 전체 정지 요청')
      : [];
    const cancellationInfo = cancellations.length
      ? { cancelledOperationIds: cancellations.map((request) => request.operationId) }
      : {};
    const settleOpts = timeoutMs ? { timeoutMs } : {};
    const sent = [];
    let settle = null;
    let attempt = 0;
    for (attempt = 1; attempt <= 2; attempt++) {
      for (const command of target.commands) {
        const r = await runCommand(command);
        const code = r.status?.code;
        sent.push({ attempt, command, status: r.status ?? null, ...(r.outcome && r.outcome !== 'completed' ? { outcome: r.outcome, error: r.error } : {}) });
        if (code === undefined || code === null || r.outcome === SEND_OUTCOME_UNKNOWN || r.status?.complete === false) {
          // 전송 실패/타임아웃 — 결과 미확정. 같은 명령을 더 보내지 않고 그대로 알린다.
          return textResult({ ok: false, error: 'stop-not-confirmed', mode: target.mode, attempts: attempt, sent, settled: false, ...cancellationInfo,
            skipped: target.skipped ?? [], outcome: r.outcome ?? SEND_OUTCOME_UNKNOWN,
            hint: r.hint ?? r.recommendedAction ?? 'show_threads 로 상태를 관측한 뒤 판단할 것.' });
        }
        if (!STOP_ACCEPTED_STATUS.has(code)) {
          return textResult({ ok: false, error: 'stop-rejected', mode: target.mode, attempts: attempt, sent, settled: false, skipped: target.skipped ?? [], outcome: 'completed', ...cancellationInfo,
            threads: target.listed ?? [],
            threadsSample: "before-stop",
            hint: `제어기가 ${command} 를 STATUS ${code} 로 거부했다 — 쓰레드 이름을 확인하세요. 영숫자·_ 이외 문자가 든 이름은 이름별 Stop에서 지원되지 않습니다(-712). 전체 정지는 사용자 의도를 확인한 뒤 별도로 요청하세요.` });
        }
      }
      settle = await waitThreadsSettle(target.names, settleOpts);
      if (settle.settled) {
        if (target.skipped?.length > 0) {
          return textResult({
            ok: false,
            error: 'threads-skipped',
            partial: true,
            mode: target.mode,
            attempts: attempt,
            sent,
            settled: true,
            skipped: target.skipped,
            threads: settle.threads.map(compactThread),
            ...cancellationInfo,
            hint: '표현 가능한 쓰레드는 정지됐지만 영숫자·_ 이외 문자가 든 이름(콘솔 Stop 이 -712 로 거부)은 건너뛰었다. 전체 정지는 사용자 의도를 확인한 뒤 stop_threads()로 별도 요청할 것.',
          });
        }
        return textResult({ ok: true, mode: target.mode, attempts: attempt, sent, settled: true, skipped: [], threads: settle.threads.map(compactThread), ...cancellationInfo });
      }
      if (settle.unconfirmed) break;
    }
    const remainingNames = (settle?.remaining ?? []).map((t) => t.name).join(', ');
    return textResult({
      ok: false, error: settle?.unconfirmed ? 'settle-unconfirmed' : 'threads-still-active',
      mode: target.mode, attempts: Math.min(attempt, 2), sent, settled: false, unconfirmed: !!settle?.unconfirmed,
      remaining: settle?.remaining ?? [],
      skipped: target.skipped ?? [],
      ...cancellationInfo,
      hint: settle?.unconfirmed
        ? 'Stop 은 접수됐으나 Show Thread 응답이 없어 정지를 확인하지 못했다 — 정지됐다고 단정하지 말고 controller_status 로 관측할 것.'
        : `Stop 을 2회 보냈는데도 활성 쓰레드가 남았다(${remainingNames}). GPL 에 강제 kill 은 없다 — ` +
          'extension_command("gpl.controller.diagnoseStuckThread") 로 정지 위치·블로킹 호출·복구 후보(Execute <스트림>.Close())를 받고, 보낼지는 사용자에게 물을 것.',
    });
  });

// ── 실행 제어(디버그) ─────────────────────────────────────────────────────
tool('pause_thread',
  '실행 중인 스레드를 일시정지한다(Break <thread>). 사전(이미 정지면 명령 생략)·사후(실제 정지+위치) 상태 확인이 내장되어 있으니 이 도구 앞뒤에 show_thread를 끼워 넣지 말 것.',
  { thread: z.string().describe('스레드 이름(보통 프로젝트명과 동일)') },
  async ({ thread }) => {
    resetStepStreak();
    const before = await snapshotThread(thread);
    if (before && PAUSED_STATES.has(before.state)) {
      return textResult({ ok: true, alreadyPaused: true, location: locationOf(before) });
    }
    const r = await runCommand(`Break ${thread}`);
    if (!r.ok) return textResult(r);
    const wait = await waitForThreadPause(thread);
    return textResult({ ...r, stopped: wait.paused, location: locationOf(wait.detail) });
  });

tool('continue_thread',
  '일시정지된 스레드를 재개한다(Continue). 사전 상태 확인(비정지면 거부)과 재개 후 waitForStopMs 동안의 다음 정지 폴링이 내장 — 이 도구 앞뒤에 show_thread를 끼워 넣지 말 것. ' +
  'ignoreErrors=true면 -noerror. 특정 줄 도달이 목적이면 run_to_line을 쓸 것. [실행 재개 — 모션 영향 가능]',
  {
    thread: z.string(),
    ignoreErrors: z.boolean().optional(),
    waitForStopMs: z.number().int().min(0).max(120000).optional()
      .describe('다음 정지를 기다리는 시간(ms, 기본 3000). 브레이크포인트 도달을 기다릴 땐 크게'),
  },
  async ({ thread, ignoreErrors, waitForStopMs }) => {
    resetStepStreak();
    const before = await snapshotThread(thread);
    if (!before) return textResult(threadStateUnknownRefusal(thread, 'Continue'));
    if (!PAUSED_STATES.has(before.state)) {
      return textResult({
        ok: false, refused: 'thread-not-paused', state: before.state, location: locationOf(before),
        hint: `Continue는 정지 상태에서만 의미가 있다(현재 ${before.state}). 사전 확인은 이 도구에 내장 — 별도 show_thread 불필요.`,
      });
    }
    const r = await runCommand(`Continue ${thread}${ignoreErrors ? ' -noerror' : ''}`);
    if (String(before?.state).toLowerCase() === 'error') { r.warning = 'GPL 4.2K5 실측: Error 정지 후 Continue는 이미 실행한 Finally를 다시 실행할 수 있습니다. Catch 후 재던지기도 같습니다. 종료가 목적이면 Stop을 사용하세요.'; }
    if (!r.ok) return textResult(r);
    const wait = await waitForThreadPause(thread, {
      timeoutMs: waitForStopMs ?? 3000,
      staleLocation: before && PAUSED_STATES.has(before.state)
        ? { file: before.file, fileLine: before.fileLine } : null,
    });
    return textResult({
      ...r,
      stopped: wait.paused,
      location: locationOf(wait.detail),
      ...(wait.paused ? {} : {
        // Idle 은 "계속 실행 중" 이 아니라 그 쓰레드의 프로시저가 끝난 것이다(2026-11-13 실측: 루프 탈출 뒤 Idle 인데 "실행 중일 수 있다" 로 안내).
        note: wait.detail?.state === 'Idle'
          ? '재개 뒤 쓰레드가 끝까지 실행해 Idle 이 됐다(프로시저 종료) — 다시 서지 않는다.'
          : `waitForStopMs 내 정지 없음 — 계속 실행 중일 수 있다(마지막 관측 상태: ${wait.detail?.state ?? '불명'}). 성공/실패 판정에 이 응답을 그대로 쓰지 말 것.`,
      }),
    });
  });

tool('step_thread',
  '한 줄 스텝(Step, mode: into(기본)/over/out, 항상 -noerror). 사전(비정지면 거부)·사후(실제 정지+위치) 상태 확인이 내장 — 이 도구 앞뒤에 show_thread를 끼워 넣지 말 것. ' +
  'evals로 정지 직후 변수 관측을 배치로 묶을 수 있다. 주의: 특정 줄/분기 도달 확인이 목적이면 스텝을 반복하지 말고 run_to_line 1회를 사용할 것.',
  {
    thread: z.string(),
    mode: z.enum(['into', 'over', 'out']).optional(),
    evals: z.array(z.string()).optional()
      .describe('정지 확인 후 프레임 0에서 평가할 필드/로컬 변수 목록(점 표기·메서드 호출 불가)'),
  },
  async ({ thread, mode, evals }) => {
    const before = await snapshotThread(thread);
    if (!before) return textResult(threadStateUnknownRefusal(thread, 'Step'));
    if (!PAUSED_STATES.has(before.state)) {
      return textResult({
        ok: false, refused: 'thread-not-paused', state: before.state, location: locationOf(before),
        hint: `Step은 정지 상태에서만 가능하다(현재 ${before.state}). 실행 중이면 pause_thread 또는 run_to_line을 사용할 것. 사전 확인은 이 도구에 내장 — 별도 show_thread 불필요.`,
      });
    }
    const flag = mode === 'over' ? ' -over' : mode === 'out' ? ' -out' : '';
    const r = await runCommand(`Step ${thread}${flag} -noerror`);
    if (!r.ok) return textResult(r);
    const wait = await waitForThreadPause(thread, {
      staleLocation: before && PAUSED_STATES.has(before.state)
        ? { file: before.file, fileLine: before.fileLine } : null,
    });
    const result = { ...r, before: locationOf(before), stopped: wait.paused, location: locationOf(wait.detail) };
    if (wait.paused && evals?.length) {
      result.evals = await evalMany(thread, 0, evals);
    }
    const streak = noteStep(thread);
    if (streak >= STEP_STREAK_NUDGE_AT) {
      result.advice = `연속 스텝 ${streak}회째 — 정보를 주지 않는 줄을 한 줄씩 지나는 것은 낭비다. ` +
        '목적지가 정해져 있으면 run_to_line(중단점+Continue+정지확인을 1회 호출로 수행)을 사용하고, ' +
        '분기 결과가 코드만으로 결정되면 정적 분석으로 결론 낼 것.';
    }
    return textResult(result);
  });

tool('run_to_line',
  '지정 줄까지 실행: 임시 중단점 설정 → Continue → 실제 정지 확인 → (옵션) 변수 배치 평가 → 중단점 정리를 한 번의 호출로 수행한다. ' +
  '여러 줄을 지나 특정 지점에 도달할 때는 step_thread 반복 대신 이 도구를 사용할 것. [실행 재개 — 모션 영향 가능]',
  {
    thread: z.string(),
    file: z.string().describe('예: ProtocolModule.gpl. 위치 응답의 `<라이브러리>/<파일>` 표기도 그대로 받는다'),
    line: z.number().int().positive(),
    project: z.string().optional(),
    evals: z.array(z.string()).optional()
      .describe('정지 확인 후 프레임 0에서 평가할 필드/로컬 변수 목록(점 표기·메서드 호출 불가)'),
    keepBreakpoint: z.boolean().optional().describe(
      'true면 중단점을 남긴다(기본: 종료 시 해제). 그 줄에 원래 있던 중단점은 기본값에서도 지우지 않는다.'),
    timeoutMs: z.number().int().min(500).max(600000).optional().describe('정지 대기 한도(ms, 기본 20000)'),
  },
  async ({ thread, file: fileArg, line, project: projectArg, evals, keepBreakpoint, timeoutMs }) => {
    resetStepStreak();
    // 위치 응답의 `<라이브러리>/<파일>` 표기를 그대로 받는다 — 제어기 표기(project:<라이브러리>)로 풀어 쓴다.
    const loc = await resolveBreakpointLocation(fileArg, projectArg);
    if (loc.nestedLibrary) return textResult({ phase: 'set_breakpoint', ...nestedLibraryRefusal(loc, line) });
    const file = loc.file;
    const project = loc.project;
    // 쓰레드 상태를 모르면 Continue 여부를 판단할 수 없다 — 중단점을 걸기 전에 거부한다(§1-GZ).
    const before = await snapshotThread(thread);
    if (!before) return textResult(threadStateUnknownRefusal(thread, 'run_to_line'));
    // 그 줄에 이미 중단점이 있으면(사용자가 찍은 빨간 점·이전 호출의 잔재) 끝나고 지우지 않는다 —
    // 남의 중단점을 소리 없이 없애면 이후 실행이 서야 할 곳에서 서지 않는다.
    const shown = await showBreakpoints();
    const preexisting = !!shown.list && hasBreakpointAt(shown.list, file, line);
    const temporary = !keepBreakpoint && !preexisting;
    // 임시 BP는 에디터에 반영하지 않는다(빨간 점 깜빡임 방지). 남길 BP는 반영해 눈에 보이게 한다.
    const bpOpts = temporary ? { mirrorBreakpoints: false } : undefined;
    const bp = await runCommand(`Set Break ${project} "${file}"${line}`, bpOpts);
    if (!bp.ok) return textResult(withRewriteNote({ phase: 'set_breakpoint', ...bp }, loc));

    // 이후 어느 단계에서 예외가 나도 임시 중단점은 반드시 지운다(§1-GZ) — 남으면 에디터에 보이지 않는 BP 에서 실행이 선다.
    let cleared;
    const clearTemporary = async () => {
      if (!temporary || cleared !== undefined) return;
      try {
        cleared = (await runCommand(`Set Nobreak ${project} "${file}"${line}`, { mirrorBreakpoints: false })).ok;
      } catch {
        cleared = false;
      }
    };
    const result = { requested: { file: fileArg, line } };
    try {
      // 이미 실행 중(Running 등)이면 Continue가 불필요 — 중단점 히트만 기다린다.
      const needContinue = PAUSED_STATES.has(before.state);
      const cont = needContinue
        ? await runCommand(`Continue ${thread}`)
        : { ok: true, skipped: 'thread-already-running' };
      let wait = { paused: false, detail: null };
      if (cont.ok) {
        wait = await waitForThreadPause(thread, {
          timeoutMs: timeoutMs ?? 20000,
          staleLocation: PAUSED_STATES.has(before.state)
            ? { file: before.file, fileLine: before.fileLine } : null,
        });
      }

      // 요청 표기와 정지 위치 표기가 달라도(`Data_Store.gpl`@PaL vs `PaL/Data_Store.gpl`@App) 같은 소스면 같은 줄로 본다.
      const sameFile = !!(wait.paused && wait.detail
        && sameSourceFile({ project, file }, { project: wait.detail.project, file: wait.detail.file }));
      // 빈 줄·주석 줄을 요청하면 제어기는 다음 실행 줄에 선다(2026-11-13 실측: Shapes.gpl 142(빈 줄) → 143) — 로컬 소스로 확인되면 도달로 본다.
      const adjusted = sameFile && wait.detail.fileLine > line
        && stoppedAtNextExecutableLine(project, file, line, wait.detail.fileLine);
      const atRequestedLine = sameFile && (wait.detail.fileLine === line || adjusted);
      if (adjusted) result.adjustedTo = { line: wait.detail.fileLine, reason: '요청 줄이 빈 줄·주석이라 제어기가 다음 실행 줄에서 섰다(로컬 소스 확인).' };
      Object.assign(result, {
        continueOk: cont.ok,
        ...(cont.skipped ? { continueSkipped: cont.skipped } : {}),
        ...(cont.ok ? {} : { continueStatus: cont.status, ...(cont.hint ? { hint: cont.hint } : {}) }),
        stopped: wait.paused,
        atRequestedLine,
        location: locationOf(wait.detail),
      });
      if (wait.paused && evals?.length) {
        result.evals = await evalMany(thread, 0, evals);
      }
    } finally {
      await clearTemporary();
    }
    if (temporary) {
      result.breakpointCleared = cleared;
    } else if (preexisting) {
      result.breakpointCleared = false;
      result.breakpointKept = 'preexisting — 원래 있던 중단점이라 지우지 않았다(에디터 빨간 점일 수 있음).';
    }
    if (result.stopped && !result.atRequestedLine) {
      result.note = '요청한 줄이 아닌 다른 지점에서 정지했다(다른 브레이크포인트/에러 가능). location을 확인할 것.';
    } else if (!result.stopped && result.continueOk) {
      result.note = `${timeoutMs ?? 20000}ms 내 정지 없음 — 해당 줄이 이 실행 경로에서 실행되지 않거나 오래 걸릴 수 있다. ` +
        (temporary ? '임시 중단점은 해제했다.' : '중단점은 남아 있으니 이후 show_thread로 재확인할 것.');
    }
    return textResult(withRewriteNote(result, loc));
  });

tool('softestop',
  '모든 로봇 모션을 급정지한다(SoftEStop, 모터 전원은 유지). 안전 정지용.',
  {},
  async () => textResult(await runCommand('SoftEStop')));

// ── 브레이크포인트 ────────────────────────────────────────────────────────
// 주의: Set Break/Nobreak는 따옴표와 줄번호 사이에 공백이 없다(GDE 캡처로 검증).
tool('set_breakpoint',
  '브레이크포인트 설정(Set Break <project> "<file>"<line>). file은 따옴표 안 파일명. ' +
  '확장 브리지를 거치면 VS Code 에디터의 같은 줄에도 중단점(빨간 점)이 생겨 사용자가 무엇을 걸었는지 보고 F9로 지울 수 있다.',
  { file: z.string().describe('예: ProtocolModule.gpl. show_threads 등이 돌려준 `<라이브러리>/<파일>`(예: PaL/Data_Store.gpl)도 그대로 받는다'), line: z.number().int().positive(), project: z.string().optional() },
  async ({ file, line, project }) => {
    resetStepStreak();
    const loc = await resolveBreakpointLocation(file, project);
    if (loc.nestedLibrary) return textResult(nestedLibraryRefusal(loc, line));
    return textResult(withRewriteNote(await runCommand(`Set Break ${loc.project} "${loc.file}"${line}`), loc));
  });

tool('clear_breakpoint',
  '브레이크포인트 해제(Set Nobreak <project> "<file>"<line>). 에디터에 같은 위치의 빨간 점이 있으면 함께 지워진다.',
  { file: z.string(), line: z.number().int().positive(), project: z.string().optional() },
  async ({ file, line, project }) => {
    const loc = await resolveBreakpointLocation(file, project);
    if (loc.nestedLibrary) return textResult(nestedLibraryRefusal(loc, line));
    return textResult(withRewriteNote(await runCommand(`Set Nobreak ${loc.project} "${loc.file}"${line}`), loc));
  });

tool('list_breakpoints',
  '설정된 모든 브레이크포인트 표시(Show Break) — 프로젝트·파일·줄·히트수를 구조화해 돌려준다.',
  {},
  async () => {
    const r = await showBreakpoints();
    return textResult({
      command: 'Show Break',
      ok: r.ok,
      status: r.status,
      ...(r.error ? { error: r.error } : {}),
      ...(r.list ? { count: r.list.length, breakpoints: r.list } : {}),
    });
  });

// ── 관찰(스레드/스택/변수) ────────────────────────────────────────────────
tool('debug_snapshot',
  '디버깅 상황 파악 원샷: 전체 스레드 목록 + (지정/자동 선택한 정지 스레드의) 위치 상세 + 호출 스택 + 선택 변수 평가를 한 호출로 반환한다. ' +
  '세션 시작 직후·정지 직후 "지금 어디서 뭘 하고 있나"는 show_threads/show_thread/show_stack을 따로 부르지 말고 이걸 먼저 쓸 것.',
  {
    thread: z.string().optional().describe('생략 시 정지(Paused/Break/Error) 상태인 첫 스레드 자동 선택'),
    evals: z.array(z.string()).optional().describe('정지 스레드에서 평가할 필드/로컬 변수 목록(프로퍼티는 m_백킹 필드로 자동 재시도)'),
    frame: z.number().int().min(0).optional().describe('evals 평가 프레임(기본 0)'),
    listLocals: z.boolean().optional()
      .describe('true면 정지 위치를 품은 프로시저의 매개변수·Dim 이름을 세션 대상의 로컬 소스에서 뽑아 값을 함께 돌려준다(locals.names·values). ' +
        '이름 생략 `Show Variable <thread> <frame>` 은 4.2K5 에서 -505 라 쓰지 않는다(2026-11-13 실측). evals 이름을 추측하는 왕복을 없애는 용도'),
  },
  async ({ thread, evals, frame, listLocals }) => {
    let raw;
    try {
      raw = await sendGuarded('Show Thread -web');
    } catch (err) {
      return textResult({ ...commandFailureResult('Show Thread -web', err), transport: transportInfo() });
    }
    const status = parseStatus(raw);
    const { threads } = parseThreadList(raw);
    const result = { ok: isSuccess(status), status, summary: summarizeThreads(threads), threads: threads.map(compactThread) };
    const focus = thread
      ?? threads.find((t) => PAUSED_STATES.has(t.state))?.name
      ?? null;
    if (focus) {
      const detail = await snapshotThread(focus);
      result.focusThread = focus;
      result.location = locationOf(detail);
      const stack = await runCommand(`Show Stack ${focus}`);
      result.stack = stack.ok ? stack.data : stack;
      const isPaused = !!(detail && PAUSED_STATES.has(detail.state));
      if (listLocals && isPaused) {
        result.locals = await listLocalsFromSource(focus, frame ?? 0, typeof result.stack === 'string' ? result.stack : '');
      }
      if (evals?.length && isPaused) {
        result.evals = await evalMany(focus, frame ?? 0, evals);
      }
    } else {
      result.note = '정지 상태의 스레드가 없다. 필요하면 pause_thread 또는 run_to_line으로 정지점을 만들 것.';
    }
    return textResult(result);
  });

tool('show_threads',
  '전체 스레드 목록(Show Thread -web) — 이름 있는 키(name/state/project/procedure/file/line)로 구조화해 반환. ' +
  'verbose=true일 때만 원문 줄(rawLines)과 열 배열(fields)을 함께 준다(기본은 compact — 토큰 절약).',
  {
    verbose: z.boolean().optional().describe('원문 줄·fields 포함'),
    stack: z.boolean().optional().describe('true면 쓰레드별 스택 최대 사용량·한도 대비 %(Show Thread -stack, 90% 이상 경고)를 stackUsage 로 함께 준다'),
  },
  async ({ verbose, stack }) => {
    // 연결 실패도 controller_command 와 같은 구조(ok:false·outcome·recommendedAction)로 — 문자열 ERROR 로 떨어지면
    // 호출자가 "제어기 다운" 으로 읽는다(개선 요청 §5).
    let raw;
    try {
      raw = await sendGuarded('Show Thread -web');
    } catch (err) {
      return textResult({ ...commandFailureResult('Show Thread -web', err), transport: transportInfo() });
    }
    const status = parseStatus(raw);
    const { threads, rawLines } = parseThreadList(raw);
    return textResult({
      ok: isSuccess(status), status,
      summary: summarizeThreads(threads),
      threads: verbose ? threads : threads.map(compactThread),
      ...(verbose ? { rawLines } : {}),
      ...(stack === true ? { stackUsage: await probeStackUsage() } : {}),
    });
  });

tool('show_thread',
  '특정 스레드 상세(Show Thread <thread>) — 현재 위치/상태.',
  { thread: z.string() },
  async ({ thread }) => textResult(await runCommand(`Show Thread ${thread}`)));

tool('show_stack',
  '스레드의 호출 스택(Show Stack <thread>). frames[] 로 구조화한다 — frame ≥ 1 의 line 은 제어기가 준 "돌아가 실행할 다음 문장" 줄이고, ' +
  '로컬 소스가 있으면 실제 호출 줄을 callLine 으로 덧붙인다(2026-11-13 실측: 호출 7 → 보고 10, If 안 12 → 13 End If).',
  { thread: z.string() },
  async ({ thread }) => {
    const r = await runCommand(`Show Stack ${thread}`);
    if (!r.ok) return textResult(r);
    const frames = parseStackFrames(r.data).map((f) => {
      if (f.frame === 0) return f;
      const p = findLocalSource(null, f.file);
      let callLine;
      try { callLine = p ? callSiteLineOf(fs.readFileSync(p, 'utf8'), f.line) : undefined; } catch { callLine = undefined; }
      return callLine ? { ...f, callLine } : f;
    });
    return textResult({ ...r, frames });
  });

tool('eval_expression',
  '정지된 스레드의 특정 프레임에서 변수를 평가한다(Show Variable -eval <thread> <frame> <expr>). 결과는 `{name,type,value,kind,members?}`로 구조화된다. ' +
  '평가 가능(GPL 4.2K5 실측): 그 프레임의 로컬/파라미터, 모듈 전역, 모듈전역.public필드(theMotionLoger.lastStage 형태), 배열 인덱스 arr(i), 객체명(필드 덤프 반환), ' +
  '체인 중간의 사용자 Property/Function(마지막이 시스템 멤버여야 함: `x.loc.X`, `x.loc.Pos`). ' +
  '평가 불가: 마지막 요소가 사용자 프로퍼티/메서드(-780 — 관례 백킹 필드 m_<이름>으로 자동 재시도하고 성공하면 resolvedAs 표시), 다른 클래스 프레임의 Private 점 표기(-729), 다른 프레임의 로컬(-729), ' +
  '`Me.`(자동 제거)·CStr() 감싸기·산술(-712). 실패하면 같은 부류로 재시도하지 말고 응답 hint를 따를 것. ' +
  '여러 값은 debug_snapshot/step_thread/run_to_line의 evals로 배치하면 왕복을 아낀다.',
  {
    thread: z.string(),
    frame: z.number().int().min(0).describe('스택 프레임 인덱스(0=최상단). 로컬이 -729면 show_stack으로 프레임 확인'),
    expression: z.string().describe('로컬/필드/배열요소/객체명(프로퍼티는 m_백킹 필드 자동 재시도)'),
  },
  async ({ thread, frame, expression }) => textResult(await evalOne(thread, frame, expression)));

tool('set_variable',
  '변수/식에 값을 대입한다(Execute <expression>, <project>). 예: expression="myVar = 1". [시뮬레이션 모드 권장]',
  { expression: z.string().describe('예: someVar = 123'), project: z.string().optional() },
  async ({ expression, project }) => textResult(await runCommand(`Execute ${expression}, ${proj(project)}`)));

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[gpl-controller-mcp] ready — ${BUILD_LABEL} — target ${currentHost()}:${currentPort()}, project target is session-scoped`);
  // 시작 시 확장 브리지 상태를 한 줄 알린다(깨우지는 않는다 — 사용자가 VS Code를 열지 않았을 수 있으므로).
  void currentBridge({ force: true }).then((b) => {
    console.error(b.available
      ? `[gpl-controller-mcp] extension bridge: ON — v${b.presence.extensionVersion} pid ${b.presence.pid} (1402 명령이 확장 세션으로 나감)`
      : `[gpl-controller-mcp] extension bridge: OFF (${b.reason}) — 제어기에 직접 접속. GPL_BRIDGE=${BRIDGE_MODE}`);
  }).catch(() => { /* noop */ });
  if (LOG_FILE) {
    console.error(`[gpl-controller-mcp] session log: ${LOG_FILE}`);
    console.error(`[gpl-controller-mcp] 실시간 관찰: Get-Content "${LOG_FILE}" -Wait`);
  }
  logLine(`session start — ${BUILD_LABEL} — target ${currentHost()}:${currentPort()} (${describeAddressSource(controllerAddress())}), project target session-scoped, idleClose ${IDLE_CLOSE}ms`);
}

main().catch((err) => {
  console.error('[gpl-controller-mcp] fatal:', err);
  process.exit(1);
});
